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

import { jsonBytes } from '../../../../core/render/json.ts'
import type { AirtableAccessor } from '../../../../accessor/airtable.ts'
import {
  createComment,
  createRecords,
  deleteRecords,
  listTables,
  updateRecords,
} from '../../../../core/airtable/client.ts'
import { COMPUTED_TYPES, LINE_KEYS } from '../../../../core/airtable/constants.ts'
import {
  asRow,
  asRows,
  deletionsJsonl,
  normalizeComment,
  recordsJsonl,
} from '../../../../core/airtable/normalize.ts'
import { IOResult } from '../../../../io/types.ts'
import type { JsonObject } from '../../../../types.ts'
import { isRecord } from '../../../../utils/records.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import {
  findTable,
  jsonObject,
  noOperands,
  oneOperand,
  optionalOperand,
  run,
  scopedBase,
  stdinText,
} from './util.ts'
import { encodeText } from '../../../../shell/bytes.ts'

/**
 * Stdin's JSONL, one normalized record per line, validated whole. A line is
 * the shape records.jsonl holds, so a mount read piped through jq
 * round-trips. Every line is checked before anything is sent: a bad line 15
 * must not leave ten records already written. A blank line is skipped but
 * still counted, so a refusal names the line an editor shows.
 */
function recordLines(text: string, need: { id: boolean; fields: boolean }): JsonObject[] {
  const rows: JsonObject[] = []
  text.split('\n').forEach((line, index) => {
    if (/^[ \t\r]*$/.test(line)) return
    const where = `stdin line ${String(index + 1)}`
    let row: unknown
    try {
      row = JSON.parse(line) as unknown
    } catch {
      throw new UsageError(`${where}: not valid JSON`)
    }
    if (!isRecord(row)) throw new UsageError(`${where}: not a JSON object`)
    const unknown = Object.keys(row)
      .filter((key) => !LINE_KEYS.has(key))
      .sort(compareCodePoints)[0]
    if (unknown !== undefined) {
      throw new UsageError(`${where}: unknown key ${JSON.stringify(unknown)}`)
    }
    if ('fields' in row && !isRecord(row.fields)) {
      throw new UsageError(`${where}: "fields" must be an object`)
    }
    if (need.id && !('record_id' in row)) {
      throw new UsageError(`${where}: "record_id" is required`)
    }
    if (need.id && typeof row.record_id !== 'string') {
      throw new UsageError(`${where}: "record_id" must be a string`)
    }
    if (need.fields && !('fields' in row)) {
      throw new UsageError(`${where}: "fields" is required`)
    }
    rows.push(row)
  })
  return rows
}

/**
 * The records piped to the line, refused when there are none. Empty input is
 * no records: a line whose stdin is `/dev/null`, as every command an agent
 * runs without a terminal has, is refused as a line with no stdin is, never
 * answered as zero records written.
 */
async function stdinRecords(
  ctx: Context,
  need: { id: boolean; fields: boolean },
  missing: string,
): Promise<JsonObject[]> {
  const rows = ctx.stdin === null ? [] : recordLines(await stdinText(ctx.stdin), need)
  if (rows.length === 0) throw new UsageError(missing)
  return rows
}

/** The cells with every computed field of the table taken out. */
async function writable(
  accessor: AirtableAccessor,
  baseId: string,
  table: string,
  cells: JsonObject[],
): Promise<JsonObject[]> {
  const found = findTable(await listTables(accessor, baseId), table)
  const fields = asRows(asRow(found).fields)
  const computed = new Set(
    fields.filter((f) => COMPUTED_TYPES.has(String(f.type))).map((f) => f.name),
  )
  return cells.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !computed.has(k))))
}

/**
 * Everything the batches wrote, and the failure that stopped them. Batches
 * land one request at a time, so a failure part way leaves the earlier ones
 * written. They are printed anyway, with the error on stderr and exit 1, so
 * the line shows what reached the base. A failure before anything landed
 * throws, for the executor to render as `<prog>: <error>`; a partial one
 * carries no prefix, since only the executor knows the head word the CLI was
 * installed under, and the error names its call.
 */
async function landed(
  batches: AsyncIterable<JsonObject[]>,
  render: (rows: JsonObject[]) => Uint8Array,
): Promise<CommandFnResult> {
  const done: JsonObject[] = []
  try {
    for await (const batch of batches) done.push(...batch)
  } catch (err) {
    if (done.length === 0) throw err
    const message = err instanceof Error ? err.message : String(err)
    return [render(done), new IOResult({ exitCode: 1, stderr: encodeText(`${message}\n`) })]
  }
  return [render(done), new IOResult()]
}

async function recordCreateBody(
  accessor: AirtableAccessor,
  texts: string[],
  ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  noOperands(texts)
  const fields = fl.asStr('fields')
  const table = fl.asStr('table', '')
  let cells: JsonObject[]
  let piped = false
  if (fields !== undefined) {
    cells = [jsonObject('--fields', fields)]
  } else {
    const rows = await stdinRecords(
      ctx,
      { id: false, fields: true },
      '--fields or records on stdin are required',
    )
    cells = rows.map((row) => row.fields as JsonObject)
    piped = true
  }
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  if (piped) cells = await writable(accessor, baseId, table, cells)
  const batches = createRecords(accessor, baseId, table, cells, {
    typecast: fl.asBool('typecast'),
  })
  return landed(batches, recordsJsonl)
}

async function recordUpdateBody(
  accessor: AirtableAccessor,
  texts: string[],
  ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  const recordId = optionalOperand(texts)
  const fields = fl.asStr('fields')
  const table = fl.asStr('table', '')
  if (recordId !== null && fields === undefined) {
    throw new UsageError('--fields is required with RECORD')
  }
  if (recordId === null && fields !== undefined) {
    throw new UsageError('RECORD is required with --fields')
  }
  let ids: string[]
  let cells: JsonObject[]
  let piped = false
  if (recordId !== null && fields !== undefined) {
    ids = [recordId]
    cells = [jsonObject('--fields', fields)]
  } else {
    const rows = await stdinRecords(
      ctx,
      { id: true, fields: true },
      'RECORD --fields or records on stdin are required',
    )
    ids = rows.map((row) => String(row.record_id))
    cells = rows.map((row) => row.fields as JsonObject)
    piped = true
  }
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  if (piped) cells = await writable(accessor, baseId, table, cells)
  const updates = ids.map((id, i): [string, JsonObject] => [id, cells[i] ?? {}])
  const batches = updateRecords(accessor, baseId, table, updates, {
    typecast: fl.asBool('typecast'),
  })
  return landed(batches, recordsJsonl)
}

async function recordDeleteBody(
  accessor: AirtableAccessor,
  texts: string[],
  ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  let recordIds: string[]
  if (texts.length > 0) {
    recordIds = [...texts]
  } else {
    const rows = await stdinRecords(
      ctx,
      { id: true, fields: false },
      'RECORD or records on stdin are required',
    )
    recordIds = rows.map((row) => String(row.record_id))
  }
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const batches = deleteRecords(accessor, baseId, fl.asStr('table', ''), recordIds)
  return landed(batches, deletionsJsonl)
}

async function commentAddBody(
  accessor: AirtableAccessor,
  texts: string[],
  ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  const recordId = oneOperand(texts, 'RECORD')
  let text = fl.asStr('text')
  if (text === undefined) {
    if (ctx.stdin === null) throw new UsageError('--text or text on stdin is required')
    const piped = await stdinText(ctx.stdin)
    text = piped.endsWith('\n') ? piped.slice(0, -1) : piped
  }
  if (text === '') throw new UsageError('the comment text is empty')
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const comment = await createComment(
    accessor,
    baseId,
    fl.asStr('table', ''),
    recordId,
    text,
    fl.asStr('parent'),
  )
  return [jsonBytes(normalizeComment(comment)), new IOResult()]
}

export const recordCreate = run(recordCreateBody)
export const recordUpdate = run(recordUpdateBody)
export const recordDelete = run(recordDeleteBody)
export const commentAdd = run(commentAddBody)

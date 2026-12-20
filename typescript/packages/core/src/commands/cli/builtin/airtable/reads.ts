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
  getRecord,
  listBases,
  listComments,
  collectRecords,
  listTables,
} from '../../../../core/airtable/client.ts'
import {
  normalizeBase,
  normalizeBaseSummary,
  normalizeComment,
  normalizeTable,
  recordsJsonl,
} from '../../../../core/airtable/normalize.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { UsageError } from '../../../errors.ts'
import { findTable, noOperands, oneOperand, run, scopedBase } from './util.ts'

async function baseListBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  _fl: FlagView,
): Promise<CommandFnResult> {
  noOperands(texts)
  const bases = await listBases(accessor)
  return [jsonBytes(bases.map(normalizeBaseSummary)), new IOResult()]
}

async function baseGetBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  _fl: FlagView,
): Promise<CommandFnResult> {
  const baseId = scopedBase(accessor.config, oneOperand(texts, 'BASE'))
  for (const base of await listBases(accessor)) {
    if (base.id === baseId) {
      const tables = await listTables(accessor, baseId)
      return [jsonBytes(normalizeBase(base, tables)), new IOResult()]
    }
  }
  throw new Error(`${baseId}: no such base`)
}

async function tableGetBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  const ref = oneOperand(texts, 'TABLE')
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const table = findTable(await listTables(accessor, baseId), ref)
  if (table === undefined) throw new Error(`${ref}: no such table in ${baseId}`)
  return [jsonBytes(normalizeTable(table, baseId)), new IOResult()]
}

async function recordListBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  noOperands(texts)
  const asked = fl.asInt('max_records')
  if (asked !== undefined && asked < 1) throw new UsageError('--max-records must be at least 1')
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const cap = accessor.maxReadRecords
  const view = fl.asStr('view')
  const formula = fl.asStr('formula')
  const records = await collectRecords(accessor, baseId, fl.asStr('table', ''), {
    ...(view !== undefined ? { view } : {}),
    ...(formula !== undefined ? { formula } : {}),
    maxRecords: asked ?? cap + 1,
    fields: fl.asList('field'),
    sort: fl.asList('sort'),
  })
  if (asked === undefined && records.length > cap) {
    throw new Error(
      `more than ${String(cap)} records match (max_read_records); narrow them with --formula ` +
        'or --view, or take the first N with --max-records N',
    )
  }
  return [recordsJsonl(records), new IOResult()]
}

async function recordGetBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  const recordId = oneOperand(texts, 'RECORD')
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const record = await getRecord(accessor, baseId, fl.asStr('table', ''), recordId)
  return [recordsJsonl([record]), new IOResult()]
}

async function commentListBody(
  accessor: AirtableAccessor,
  texts: string[],
  _ctx: Context,
  fl: FlagView,
): Promise<CommandFnResult> {
  const recordId = oneOperand(texts, 'RECORD')
  const baseId = scopedBase(accessor.config, fl.asStr('base', ''))
  const comments = await listComments(accessor, baseId, fl.asStr('table', ''), recordId)
  return [jsonBytes(comments.map(normalizeComment)), new IOResult()]
}

export const baseList = run(baseListBody)
export const baseGet = run(baseGetBody)
export const tableGet = run(tableGetBody)
export const recordList = run(recordListBody)
export const recordGet = run(recordGetBody)
export const commentList = run(commentListBody)

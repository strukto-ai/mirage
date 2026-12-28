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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { touchNative } from '../drive/item.ts'
import type { GwsState } from '../store/state.ts'
import type { Spreadsheet } from '../store/types.ts'
import { asNum, asObj, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { invalidArgument, isReply, NO_ENTITY, ok } from '../wire/reply.ts'
import { addBanding, bandFloor } from './banding.ts'
import { addConditionalFormatRule, deleteConditionalFormatRule } from './conditional.ts'
import {
  autoResizeDimensions,
  deleteDimension,
  growGrid,
  insertDimension,
  frozenLeft,
  insertRefused,
  moveDimension,
  resolveDimensionRange,
  updateCells,
  updateDimensionProperties,
} from './dimension.ts'
import {
  BANDED_RANGE,
  BASIC_FILTER,
  BORDER,
  CELL_DATA,
  CONDITIONAL_RULE,
  DIMENSION,
  DIMENSION_PROPERTIES,
  GRID_RANGE,
  SHEET_PROPERTIES,
  SORT_SPECS,
  SPREADSHEET_PROPERTIES,
  unionOf,
} from './fields.ts'
import type { Field, Fields } from './fields.ts'
import { clearBasicFilter, setBasicFilter, sortRange } from './filter.ts'
import { repeatCell, updateBorders } from './format.ts'
import { cellsIn, copyTab, tabProperties, tooManyCells } from './grid.ts'
import {
  addSheet,
  freshId,
  idTaken,
  newTabRefused,
  placeTab,
  titlesOf,
  updateSheetProperties,
  updateSpreadsheetProperties,
} from './properties.ts'
import { INTERNAL, gridOf, invalid, sheetOf } from './request.ts'
import type { At } from './request.ts'
import { fmtSpreadsheet } from './spreadsheet.ts'
import { rangesOf } from './values.ts'

type Handler = (sheet: Spreadsheet, body: JsonObj, at: At) => JsonObj | Reply

function deleteSheet(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const tab = sheetOf(sheet, asNum(body.sheetId) ?? 0, at)
  if (isReply(tab)) return tab
  const left = sheet.tabs.filter((t) => t !== tab)
  if (left.length === 0) return invalid(at, "You can't remove all the sheets in a document.")
  if (left.every((t) => t.properties.hidden === true))
    return invalid(at, "You can't remove all the visible sheets in a document.")
  sheet.tabs = left
  return {}
}

// Google calls a copy `Copy of X`, the next ones `Copy of X 1`, `Copy of X 2`, ...
function copyTitle(sheet: Spreadsheet, title: string): string {
  const titles = titlesOf(sheet)
  const name = `Copy of ${title}`
  let n = 0
  while (titles.has((n === 0 ? name : `${name} ${String(n)}`).toLowerCase())) n += 1
  return n === 0 ? name : `${name} ${String(n)}`
}

// The copy carries everything the tab holds and lands at index 0 when the
// request names no index, which is where the live API puts it.
function duplicateSheet(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const src = sheetOf(sheet, asNum(body.sourceSheetId) ?? 0, at)
  if (isReply(src)) return src
  const newSheetId = asNum(body.newSheetId)
  const index = asNum(body.insertSheetIndex) ?? 0
  if (idTaken(sheet, newSheetId) || index < 0) return INTERNAL
  const title = asStr(body.newSheetName) || copyTitle(sheet, src.title)
  const refused = newTabRefused(sheet, newSheetId, title)
  if (refused !== null) return invalid(at, refused)
  const copy = copyTab(src, newSheetId ?? freshId(sheet), title, bandFloor(sheet))
  placeTab(sheet, copy, index)
  return { duplicateSheet: { properties: tabProperties(copy, sheet.tabs.indexOf(copy)) } }
}

function insertDimensionRequest(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const { startIndex, endIndex } = asObj(body.range)
  if (startIndex === undefined || endIndex === undefined)
    return invalid(at, `range.${startIndex === undefined ? 'startIndex' : 'endIndex'} must be set`)
  const range = resolveDimensionRange(sheet, asObj(body.range), at, 'range.')
  if (isReply(range)) return range
  const before = body.inheritFromBefore === true
  const held = cellsIn(sheet.tabs)
  const { tab, dimension } = range
  const added = (range.endIndex - range.startIndex) * (dimension === 'ROWS' ? tab.cols : tab.rows)
  const refused = insertRefused(range, before) ?? tooManyCells(held, held + added)
  if (refused !== null) return invalid(at, refused)
  insertDimension(range, before ? range.startIndex - 1 : range.startIndex)
  return {}
}

function deleteDimensionRequest(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const range = resolveDimensionRange(sheet, asObj(body.range), at)
  if (isReply(range)) return range
  const refused = frozenLeft(range) ?? deleteDimension(range)
  return refused === null ? {} : invalid(at, refused)
}

function appendDimension(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const tab = gridOf(sheet, asNum(body.sheetId) ?? 0, at)
  if (isReply(tab)) return tab
  const { dimension } = body
  if (dimension !== 'ROWS' && dimension !== 'COLUMNS') return invalid(at, 'No dimension specified')
  const length = asNum(body.length) ?? 0
  if (length < 1) return INTERNAL
  growGrid(tab, dimension, length)
  return {}
}

function moveDimensionRequest(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const range = resolveDimensionRange(sheet, asObj(body.source), at)
  if (isReply(range)) return range
  const refused = moveDimension(range, asNum(body.destinationIndex) ?? 0)
  return refused === null ? {} : invalid(at, refused)
}

const HANDLERS: Record<string, Handler> = {
  addSheet,
  deleteSheet,
  updateSheetProperties,
  duplicateSheet,
  insertDimension: insertDimensionRequest,
  deleteDimension: deleteDimensionRequest,
  appendDimension,
  moveDimension: moveDimensionRequest,
  autoResizeDimensions,
  updateCells,
  updateSpreadsheetProperties,
  repeatCell,
  updateBorders,
  updateDimensionProperties,
  addBanding,
  setBasicFilter,
  clearBasicFilter,
  sortRange,
  addConditionalFormatRule,
  deleteConditionalFormatRule,
}

// The rest of the Request union the live API documents. The sim refuses
// these in words of its own rather than accept them and change nothing;
// a name outside the union gets the live API's own refusal.
const UNMODELED = [
  'updateNamedRange',
  'addNamedRange',
  'deleteNamedRange',
  'autoFill',
  'cutPaste',
  'copyPaste',
  'mergeCells',
  'unmergeCells',
  'addFilterView',
  'appendCells',
  'deleteEmbeddedObject',
  'deleteFilterView',
  'duplicateFilterView',
  'findReplace',
  'insertRange',
  'updateEmbeddedObjectPosition',
  'pasteData',
  'textToColumns',
  'updateFilterView',
  'deleteRange',
  'updateConditionalFormatRule',
  'setDataValidation',
  'addProtectedRange',
  'updateProtectedRange',
  'deleteProtectedRange',
  'addChart',
  'updateChartSpec',
  'updateBanding',
  'deleteBanding',
  'createDeveloperMetadata',
  'updateDeveloperMetadata',
  'deleteDeveloperMetadata',
  'randomizeRange',
  'addDimensionGroup',
  'deleteDimensionGroup',
  'updateDimensionGroup',
  'trimWhitespace',
  'deleteDuplicates',
  'updateEmbeddedObjectBorder',
  'addSlicer',
  'updateSlicerSpec',
  'addDataSource',
  'updateDataSource',
  'deleteDataSource',
  'refreshDataSource',
  'cancelDataSourceRefresh',
  'addTable',
  'updateTable',
  'deleteTable',
]

const RANGE_LIST: Field = { list: 'string' }
const DIMENSION_RANGE: Fields = [
  ['sheetId', 'int32'],
  ['dimension', DIMENSION],
  ['startIndex', 'int32'],
  ['endIndex', 'int32'],
]
const ROWS: Field = { list: [['values', { list: CELL_DATA }]] }
const SHEET_ID = ['sheetId', 'int32'] as const
const FIELDS = ['fields', 'string'] as const

const REQUEST: Fields = unionOf('kind', [
  ['addSheet', [['properties', SHEET_PROPERTIES]]],
  ['deleteSheet', [SHEET_ID]],
  ['updateSheetProperties', [['properties', SHEET_PROPERTIES], FIELDS]],
  [
    'duplicateSheet',
    [
      ['sourceSheetId', 'int32'],
      ['insertSheetIndex', 'int32'],
      ['newSheetId', 'int32'],
      ['newSheetName', 'string'],
    ],
  ],
  [
    'insertDimension',
    [
      ['range', DIMENSION_RANGE],
      ['inheritFromBefore', 'bool'],
    ],
  ],
  ['deleteDimension', [['range', DIMENSION_RANGE]]],
  ['appendDimension', [SHEET_ID, ['dimension', DIMENSION], ['length', 'int32']]],
  [
    'moveDimension',
    [
      ['source', DIMENSION_RANGE],
      ['destinationIndex', 'int32'],
    ],
  ],
  [
    'autoResizeDimensions',
    [
      ['dimensions', DIMENSION_RANGE],
      ['dataSourceSheetDimensions', null],
    ],
  ],
  [
    'updateCells',
    unionOf(
      'area',
      [
        ['rows', ROWS],
        FIELDS,
        ['start', [SHEET_ID, ['rowIndex', 'int32'], ['columnIndex', 'int32']]],
        ['range', GRID_RANGE],
      ],
      ['start', 'range'],
    ),
  ],
  ['updateSpreadsheetProperties', [['properties', SPREADSHEET_PROPERTIES], FIELDS]],
  ['repeatCell', [['range', GRID_RANGE], ['cell', CELL_DATA], FIELDS]],
  [
    'updateBorders',
    [
      ['range', GRID_RANGE],
      ['top', BORDER],
      ['bottom', BORDER],
      ['left', BORDER],
      ['right', BORDER],
      ['innerHorizontal', BORDER],
      ['innerVertical', BORDER],
    ],
  ],
  [
    'updateDimensionProperties',
    [
      ['range', DIMENSION_RANGE],
      ['dataSourceSheetRange', null],
      ['properties', DIMENSION_PROPERTIES],
      FIELDS,
    ],
  ],
  ['addBanding', [['bandedRange', BANDED_RANGE]]],
  ['setBasicFilter', [['filter', BASIC_FILTER]]],
  ['clearBasicFilter', [SHEET_ID]],
  [
    'sortRange',
    [
      ['range', GRID_RANGE],
      ['sortSpecs', SORT_SPECS],
    ],
  ],
  [
    'addConditionalFormatRule',
    [
      ['rule', CONDITIONAL_RULE],
      ['index', 'int32'],
    ],
  ],
  ['deleteConditionalFormatRule', [['index', 'int32'], SHEET_ID]],
  ...UNMODELED.map((kind) => [kind, null] as const),
])

/** The body of spreadsheets.batchUpdate. */
export const BATCH_UPDATE: Fields = [
  ['requests', { list: REQUEST }],
  ['includeSpreadsheetInResponse', 'bool'],
  ['responseRanges', RANGE_LIST],
  ['responseIncludeGridData', 'bool'],
  ['commentsViewMode', 'string'],
]

/**
 * Applies every request of a batch, or none.
 *
 * @param echo the rest of the body, which may ask for the spreadsheet back.
 */
export function sheetsBatchUpdate(
  st: GwsState,
  id: string,
  requests: JsonObj[],
  echo: JsonObj = {},
): Reply {
  const current = st.sheets.get(id)
  if (current === undefined) return NO_ENTITY
  if (requests.length === 0) return invalidArgument('Must specify at least one request.')
  // Later requests may depend on earlier ones, but no change is published
  // until the entire batch succeeds, including the linked Drive metadata.
  const sheet = structuredClone(current)
  const replies: JsonValue[] = []
  for (const [index, request] of requests.entries()) {
    const [kind] = Object.keys(request)
    if (kind === undefined) {
      return invalidArgument(`Invalid requests[${String(index)}]: No request set.`)
    }
    const handler = Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind] : undefined
    if (handler === undefined) return invalidArgument(`Unsupported request: ${kind}`)
    const at = { index, kind }
    const before = cellsIn(sheet.tabs)
    const reply = handler(sheet, asObj(request[kind]), at)
    if (isReply(reply)) return reply
    const refused = tooManyCells(before, cellsIn(sheet.tabs))
    if (refused !== null) return invalid(at, refused)
    replies.push(reply)
  }
  const ranges = rangesOf(sheet, asStrArr(echo.responseRanges) ?? [])
  if (isReply(ranges)) return ranges
  st.sheets.set(id, sheet)
  const file = st.files.get(id)
  if (file !== undefined && sheet.title !== current.title) file.name = sheet.title
  touchNative(st, id)
  return ok({
    spreadsheetId: id,
    replies,
    ...(echo.includeSpreadsheetInResponse === true
      ? {
          updatedSpreadsheet: fmtSpreadsheet(
            sheet,
            id,
            echo.responseIncludeGridData === true,
            ranges,
          ),
        }
      : {}),
    commentUpdateState: 'NO_UPDATES_REQUESTED',
  })
}

// sheets.copyTo copies one tab into another spreadsheet (or back into the
// same one) and returns the new tab's SheetProperties, not a batch reply.
export function copySheetTo(
  st: GwsState,
  sourceId: string,
  sheetId: number,
  destinationId: string,
): Reply {
  const source = st.sheets.get(sourceId)
  const destination = st.sheets.get(destinationId)
  if (source === undefined) return NO_ENTITY
  if (destination === undefined)
    return invalidArgument(`Invalid destinationSpreadsheetId [${destinationId}]`)
  const tab = source.tabs.find((t) => t.sheetId === sheetId)
  if (tab === undefined) return invalidArgument(`The sheet (${String(sheetId)}) does not exist.`)
  const held = cellsIn(destination.tabs)
  const refused = tooManyCells(held, held + tab.rows * tab.cols)
  if (refused !== null) return invalidArgument(refused)
  const title = copyTitle(destination, tab.title)
  const copy = copyTab(tab, freshId(destination), title, bandFloor(destination))
  destination.tabs.push(copy)
  touchNative(st, destinationId)
  return ok(tabProperties(copy, destination.tabs.length - 1))
}

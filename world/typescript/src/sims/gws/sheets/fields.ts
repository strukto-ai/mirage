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

import type { JsonValue } from '../../../engine/index.ts'
import { asObj, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'

// The field trees of the Sheets messages this sim stores, each in proto field
// order. One tree answers three questions: which paths a FieldMask may name,
// the order the live API renders keys in (it follows the field numbers, not
// the order a caller wrote them), and where a Color sits, since every Color
// is quantized and mirrored into its `...Style` twin. A scalar child says its
// type, which `proto.ts` reads a body by, and a null one is anything the sim
// keeps no tree for; `list` and `map` children are repeated fields, which a
// mask cannot reach into but whose elements still render in order.
export type Field = Fields | null | Scalar | { list: Field } | { map: Fields } | Enumerated
export type Fields = readonly (readonly [string, Field])[]
export type Scalar = 'string' | 'int32' | 'bool' | 'float' | 'double' | 'row'

export function isMessage(child: Field | undefined): child is Fields {
  return Array.isArray(child)
}

/** A field's name as its proto spells it. */
export const snake = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)

export interface Enumerated {
  /** The API the enum is in, Sheets when not said. */
  service?: string
  type: string
  values: readonly string[]
}

export const oneOf = (type: string, values: string): Enumerated => ({
  type,
  values: values.split(' '),
})
export const DIMENSION = oneOf('Dimension', 'DIMENSION_UNSPECIFIED ROWS COLUMNS')
export const INPUT_OPTION = oneOf(
  'ValueInputOption',
  'INPUT_VALUE_OPTION_UNSPECIFIED RAW USER_ENTERED',
)
export const RENDER_OPTION = oneOf('ValueRenderOption', 'FORMATTED_VALUE UNFORMATTED_VALUE FORMULA')
export const INSERT_OPTION = oneOf('InsertDataOption', 'OVERWRITE INSERT_ROWS')
export const DATES_OPTION = oneOf('DateTimeRenderOption', 'SERIAL_NUMBER FORMATTED_STRING')

export const COLOR: Fields = [
  ['red', 'float'],
  ['green', 'float'],
  ['blue', 'float'],
  ['alpha', 'float'],
]

/** The messages that hold a union, its name, and the members only one of which is ever set. */
export const UNIONS = new Map<Fields, { name: string; members: readonly string[] }>()

/** Marks a message's fields, or those named, as one union. */
export function unionOf(
  name: string,
  fields: Fields,
  members: readonly string[] = fields.map(([key]) => key),
): Fields {
  UNIONS.set(fields, { name, members })
  return fields
}

const COLOR_STYLE: Fields = unionOf('kind', [
  ['rgbColor', COLOR],
  [
    'themeColor',
    oneOf(
      'ThemeColorType',
      'THEME_COLOR_TYPE_UNSPECIFIED TEXT BACKGROUND ACCENT1 ACCENT2 ACCENT3 ACCENT4 ACCENT5 ACCENT6 LINK',
    ),
  ],
])

export const BORDER: Fields = [
  [
    'style',
    oneOf(
      'CellFormat.Border.Style',
      'STYLE_UNSPECIFIED DOTTED DASHED SOLID SOLID_MEDIUM SOLID_THICK NONE DOUBLE',
    ),
  ],
  ['width', 'int32'],
  ['color', COLOR],
  ['colorStyle', COLOR_STYLE],
]

const BORDERS: Fields = [
  ['top', BORDER],
  ['bottom', BORDER],
  ['left', BORDER],
  ['right', BORDER],
]

const TEXT_FORMAT: Fields = [
  ['foregroundColor', COLOR],
  ['fontFamily', 'string'],
  ['fontSize', 'int32'],
  ['bold', 'bool'],
  ['italic', 'bool'],
  ['strikethrough', 'bool'],
  ['underline', 'bool'],
  ['foregroundColorStyle', COLOR_STYLE],
  ['link', [['uri', 'string']]],
]

export const CELL_FORMAT: Fields = [
  [
    'numberFormat',
    [
      [
        'type',
        oneOf(
          'NumberFormat.NumberFormatType',
          'NUMBER_FORMAT_TYPE_UNSPECIFIED TEXT NUMBER PERCENT CURRENCY DATE TIME DATE_TIME SCIENTIFIC',
        ),
      ],
      ['pattern', 'string'],
    ],
  ],
  ['backgroundColor', COLOR],
  ['borders', BORDERS],
  [
    'padding',
    [
      ['top', 'int32'],
      ['right', 'int32'],
      ['bottom', 'int32'],
      ['left', 'int32'],
    ],
  ],
  [
    'horizontalAlignment',
    oneOf('HorizontalAlign', 'HORIZONTAL_ALIGN_UNSPECIFIED LEFT CENTER RIGHT'),
  ],
  ['verticalAlignment', oneOf('VerticalAlign', 'VERTICAL_ALIGN_UNSPECIFIED TOP MIDDLE BOTTOM')],
  [
    'wrapStrategy',
    oneOf('WrapStrategy', 'WRAP_STRATEGY_UNSPECIFIED OVERFLOW_CELL LEGACY_WRAP CLIP WRAP'),
  ],
  [
    'textDirection',
    oneOf('TextDirection', 'TEXT_DIRECTION_UNSPECIFIED LEFT_TO_RIGHT RIGHT_TO_LEFT'),
  ],
  ['textFormat', TEXT_FORMAT],
  [
    'hyperlinkDisplayType',
    oneOf('HyperlinkDisplayType', 'HYPERLINK_DISPLAY_TYPE_UNSPECIFIED LINKED PLAIN_TEXT'),
  ],
  [
    'textRotation',
    unionOf('type', [
      ['angle', 'int32'],
      ['vertical', 'bool'],
    ]),
  ],
  ['backgroundColorStyle', COLOR_STYLE],
]

const EXTENDED_VALUE: Fields = unionOf('value', [
  ['numberValue', 'double'],
  ['stringValue', 'string'],
  ['boolValue', 'bool'],
  ['formulaValue', 'string'],
  [
    'errorValue',
    [
      [
        'type',
        oneOf(
          'ExtendedValue.ErrorValue.ErrorType',
          'ERROR_TYPE_UNSPECIFIED ERROR NULL_VALUE DIVIDE_BY_ZERO VALUE REF NAME NUM N_A LOADING',
        ),
      ],
      ['message', 'string'],
    ],
  ],
])

export const CELL_DATA: Fields = [
  ['userEnteredValue', EXTENDED_VALUE],
  ['effectiveValue', EXTENDED_VALUE],
  ['formattedValue', 'string'],
  ['userEnteredFormat', CELL_FORMAT],
  ['effectiveFormat', CELL_FORMAT],
  ['hyperlink', 'string'],
  ['note', 'string'],
  ['textFormatRuns', null],
  ['dataValidation', null],
  ['pivotTable', null],
  ['dataSourceTable', null],
  ['dataSourceFormula', null],
  ['chipRuns', null],
]

export const DIMENSION_PROPERTIES: Fields = [
  ['hiddenByFilter', 'bool'],
  ['hiddenByUser', 'bool'],
  ['pixelSize', 'int32'],
  ['developerMetadata', null],
  ['dataSourceColumnReference', null],
]

export const GRID_RANGE: Fields = [
  ['sheetId', 'int32'],
  ['startRowIndex', 'int32'],
  ['endRowIndex', 'int32'],
  ['startColumnIndex', 'int32'],
  ['endColumnIndex', 'int32'],
]

const BANDING_PROPERTIES: Fields = [
  ['headerColor', COLOR],
  ['firstBandColor', COLOR],
  ['secondBandColor', COLOR],
  ['footerColor', COLOR],
  ['headerColorStyle', COLOR_STYLE],
  ['firstBandColorStyle', COLOR_STYLE],
  ['secondBandColorStyle', COLOR_STYLE],
  ['footerColorStyle', COLOR_STYLE],
]

export const BANDED_RANGE: Fields = [
  ['bandedRangeId', 'int32'],
  ['range', GRID_RANGE],
  ['rowProperties', BANDING_PROPERTIES],
  ['columnProperties', BANDING_PROPERTIES],
  ['bandedRangeReference', 'string'],
]

const BOOLEAN_CONDITION: Fields = [
  [
    'type',
    oneOf(
      'BooleanCondition.ConditionType',
      'CONDITION_TYPE_UNSPECIFIED NUMBER_GREATER NUMBER_GREATER_THAN_EQ NUMBER_LESS ' +
        'NUMBER_LESS_THAN_EQ NUMBER_EQ NUMBER_NOT_EQ NUMBER_BETWEEN NUMBER_NOT_BETWEEN ' +
        'TEXT_CONTAINS TEXT_NOT_CONTAINS TEXT_STARTS_WITH TEXT_ENDS_WITH TEXT_EQ TEXT_IS_EMAIL ' +
        'TEXT_IS_URL DATE_EQ DATE_BEFORE DATE_AFTER DATE_ON_OR_BEFORE DATE_ON_OR_AFTER ' +
        'DATE_BETWEEN DATE_NOT_BETWEEN DATE_IS_VALID ONE_OF_RANGE ONE_OF_LIST BLANK NOT_BLANK ' +
        'CUSTOM_FORMULA BOOLEAN TEXT_NOT_EQ DATE_NOT_EQ FILTER_EXPRESSION',
    ),
  ],
  [
    'values',
    {
      list: [
        [
          'relativeDate',
          oneOf(
            'RelativeDate',
            'RELATIVE_DATE_UNSPECIFIED PAST_YEAR PAST_MONTH PAST_WEEK YESTERDAY TODAY TOMORROW',
          ),
        ],
        ['userEnteredValue', 'string'],
        ['dropdownStyle', null],
      ],
    },
  ],
  ['allowMultipleSelections', 'bool'],
]

const FILTER_CRITERIA: Fields = [
  ['hiddenValues', { list: 'string' }],
  ['condition', BOOLEAN_CONDITION],
  ['visibleBackgroundColor', COLOR],
  ['visibleForegroundColor', COLOR],
  ['visibleBackgroundColorStyle', COLOR_STYLE],
  ['visibleForegroundColorStyle', COLOR_STYLE],
]

export const SORT_SPECS: Field = {
  list: [
    ['dimensionIndex', 'int32'],
    ['sortOrder', oneOf('SortOrder', 'SORT_ORDER_UNSPECIFIED ASCENDING DESCENDING')],
    ['foregroundColor', COLOR],
    ['backgroundColor', COLOR],
    ['foregroundColorStyle', COLOR_STYLE],
    ['backgroundColorStyle', COLOR_STYLE],
    ['dataSourceColumnReference', null],
  ],
}

export const BASIC_FILTER: Fields = [
  ['range', GRID_RANGE],
  ['sortSpecs', SORT_SPECS],
  ['criteria', { map: FILTER_CRITERIA }],
  [
    'filterSpecs',
    {
      list: [
        ['columnIndex', 'int32'],
        ['filterCriteria', FILTER_CRITERIA],
        ['dataSourceColumnReference', null],
      ],
    },
  ],
  ['tableId', 'string'],
]

export const CONDITIONAL_RULE: Fields = [
  ['ranges', { list: GRID_RANGE }],
  [
    'booleanRule',
    [
      ['condition', BOOLEAN_CONDITION],
      ['format', CELL_FORMAT],
    ],
  ],
  ['gradientRule', null],
]

// What a `fields` mask on spreadsheets.get may name, down to the cells the
// sim renders. A null child here is a message the sim keeps no tree for
// (`charts`), and a read mask may name anything below it.
const GRID_DATA: Fields = [
  ['startRow', 'int32'],
  ['startColumn', 'int32'],
  ['rowData', { list: [['values', { list: CELL_DATA }]] }],
  ['rowMetadata', { list: DIMENSION_PROPERTIES }],
  ['columnMetadata', { list: DIMENSION_PROPERTIES }],
]

export const SHEET_PROPERTIES: Fields = [
  ['sheetId', 'int32'],
  ['title', 'string'],
  ['index', 'int32'],
  ['sheetType', oneOf('SheetType', 'SHEET_TYPE_UNSPECIFIED GRID OBJECT DATA_SOURCE')],
  [
    'gridProperties',
    [
      ['rowCount', 'int32'],
      ['columnCount', 'int32'],
      ['frozenRowCount', 'int32'],
      ['frozenColumnCount', 'int32'],
      ['hideGridlines', 'bool'],
      ['rowGroupControlAfter', 'bool'],
      ['columnGroupControlAfter', 'bool'],
    ],
  ],
  ['hidden', 'bool'],
  ['tabColor', COLOR],
  ['rightToLeft', 'bool'],
  ['tabColorStyle', COLOR_STYLE],
  ['dataSourceSheetProperties', null],
]

export const SPREADSHEET_PROPERTIES: Fields = [
  ['title', 'string'],
  ['locale', 'string'],
  [
    'autoRecalc',
    oneOf(
      'SpreadsheetProperties.RecalculationInterval',
      'RECALCULATION_INTERVAL_UNSPECIFIED ON_CHANGE MINUTE HOUR',
    ),
  ],
  ['timeZone', 'string'],
  ['defaultFormat', CELL_FORMAT],
  ['iterativeCalculationSettings', null],
  ['spreadsheetTheme', null],
  ['importFunctionsExternalUrlAccessAllowed', 'bool'],
]

const SHEET: Fields = [
  ['properties', SHEET_PROPERTIES],
  ['data', { list: GRID_DATA }],
  ['merges', { list: GRID_RANGE }],
  ['conditionalFormats', { list: CONDITIONAL_RULE }],
  ['filterViews', null],
  ['protectedRanges', null],
  ['basicFilter', BASIC_FILTER],
  ['charts', null],
  ['bandedRanges', { list: BANDED_RANGE }],
  ['developerMetadata', null],
  ['rowGroups', null],
  ['columnGroups', null],
  ['slicers', null],
  ['tables', null],
  ['drawings', null],
  ['embeddedImages', null],
  ['commentAnchors', null],
]

export const SPREADSHEET: Fields = [
  ['spreadsheetId', 'string'],
  ['properties', SPREADSHEET_PROPERTIES],
  ['sheets', { list: SHEET }],
  ['namedRanges', null],
  ['spreadsheetUrl', 'string'],
  ['developerMetadata', null],
  ['dataSources', null],
  ['dataSourceSchedules', null],
  ['commentsViewMode', 'string'],
  ['comments', null],
]

export const VALUE_RANGE: Fields = [
  ['range', 'string'],
  ['majorDimension', DIMENSION],
  ['values', { list: 'row' }],
]

// Width follows the style on the live API, whatever width the caller sent.
const BORDER_WIDTH: Record<string, number> = {
  DOTTED: 1,
  DASHED: 1,
  SOLID: 1,
  SOLID_MEDIUM: 2,
  SOLID_THICK: 3,
  DOUBLE: 3,
}

// A channel the way Sheets stores it: the proto `float` it arrives as, times
// 255 in float arithmetic and truncated to a byte, reported as the float32
// that byte divided by 255 is, printed as its shortest round-tripping
// decimal. So 0.9 comes back 0.8980392 and 0.5 comes back 0.49803922, while
// 0.4, or any value read back from Sheets, stays as it is.
function channel(value: number): number {
  const byte = Math.floor(Math.fround(Math.fround(Math.min(Math.max(value, 0), 1)) * 255))
  const f = Math.fround(byte / 255)
  for (let digits = 1; digits <= 9; digits += 1) {
    const shortest = Number(f.toPrecision(digits))
    if (Math.fround(shortest) === f) return shortest
  }
  return f
}

// A zero channel is absent, as proto3 renders it, so black is `{}`.
function color(value: JsonObj): JsonObj {
  const out: JsonObj = {}
  for (const [key] of COLOR) {
    const v = value[key]
    if (typeof v !== 'number') continue
    const c = key === 'alpha' ? v : channel(v)
    if (c !== 0) out[key] = c
  }
  return out
}

// A message's value in the order and shape the live API reports it: keys in
// field order and unknown ones dropped, an emptied message gone, every Color
// quantized, each `X` paired with its `XStyle` twin (the style wins when
// both came in), a border's width taken from its style, and a border side
// set to NONE gone.
export function canonical(value: JsonObj, fields: Fields): JsonObj {
  const out: JsonObj = {}
  for (const [key, child] of fields) {
    const v = value[key]
    if (v === undefined) continue
    if (fields === BORDERS && isObj(v) && v.style === 'NONE') continue
    const next = canonicalField(v, child)
    if (isMessage(child) && child !== COLOR && isObj(next) && Object.keys(next).length === 0) {
      continue
    }
    out[key] = next
  }
  for (const [key, child] of fields) {
    const style = `${key}Style`
    if (child !== COLOR || !fields.some(([name]) => name === style)) continue
    const twin = out[style]
    if (isObj(twin)) {
      if (isObj(twin.rgbColor)) out[key] = { ...twin.rgbColor }
    } else if (isObj(out[key])) out[style] = { rgbColor: { ...out[key] } }
  }
  if (fields === BORDER && typeof out.style === 'string') {
    const width = BORDER_WIDTH[out.style]
    if (width !== undefined) out.width = width
    out.color ??= {}
    out.colorStyle ??= { rgbColor: { ...asObj(out.color) } }
  }
  return ordered(out, fields)
}

function canonicalField(value: JsonValue, child: Field): JsonValue {
  if (child === COLOR) return isObj(value) ? color(value) : value
  return viaField(value, child, canonical)
}

// Keys in field order, recursively, without touching any value.
export function ordered(value: JsonObj, fields: Fields): JsonObj {
  const out: JsonObj = {}
  for (const [key, child] of fields) {
    const v = value[key]
    if (v !== undefined) out[key] = viaField(v, child, ordered)
  }
  return out
}

// `fn` applied to every message a field holds: the one message, each
// element of a repeated one, each value of a map. A message is a Fields
// array, which is why that test comes first: an array has a `map` of its
// own.
function viaField(
  value: JsonValue,
  child: Field,
  fn: (v: JsonObj, fields: Fields) => JsonObj,
): JsonValue {
  if (isMessage(child)) return isObj(value) ? fn(value, child) : value
  if (child === null || typeof child === 'string' || 'values' in child) return value
  if ('list' in child) {
    return Array.isArray(value) ? value.map((v) => viaField(v, child.list, fn)) : value
  }
  if (!isObj(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, isObj(v) ? fn(v, child.map) : v]),
  )
}

/** Clears what a union holds beside the member about to be set. */
export function dropOthers(value: JsonObj, key: string, fields: Fields): void {
  const { members = [] } = UNIONS.get(fields) ?? {}
  if (members.includes(key)) for (const one of members) if (one !== key) delete value[one]
}

// The layering an effective format is built from: `over` wins field by
// field, and a Color is one field, so a band's `{blue: 1}` over white is
// blue rather than white with a blue channel.
export function merged(base: JsonObj, over: JsonObj, fields: Fields): JsonObj {
  const out: JsonObj = { ...base }
  for (const [key, child] of fields) {
    const v = over[key]
    if (v === undefined) continue
    dropOthers(out, key, fields)
    const b = out[key]
    out[key] = isMessage(child) && child !== COLOR && isObj(b) && isObj(v) ? merged(b, v, child) : v
  }
  return out
}

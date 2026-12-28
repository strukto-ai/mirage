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

import type { Reply } from '../../../engine/index.ts'
import type { SheetTab, Spreadsheet } from '../store/types.ts'
import { asNum, asObj, asObjArr, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply } from '../wire/reply.ts'
import { CONDITIONAL_RULE, canonical } from './fields.ts'
import { compared, isReadable, plainOf } from './formula.ts'
import type { FormulaEvaluator, Scalar } from './formula.ts'
import { plainNumber } from './number.ts'
import { copiedFormula, namesOther } from './refs.ts'
import {
  INTERNAL,
  boundsOf,
  covers,
  gridOf,
  invalid,
  rangeOn,
  rectOf,
  storedRange,
} from './request.ts'
import type { At, Rect } from './request.ts'
import { decimalOf, typedValue } from './typed.ts'

// The types a rule and a filter both take, with how many values each needs.
const VALUES: Readonly<Record<string, number>> = {
  NUMBER_GREATER: 1,
  NUMBER_GREATER_THAN_EQ: 1,
  NUMBER_LESS: 1,
  NUMBER_LESS_THAN_EQ: 1,
  NUMBER_EQ: 1,
  NUMBER_NOT_EQ: 1,
  NUMBER_BETWEEN: 2,
  NUMBER_NOT_BETWEEN: 2,
  TEXT_CONTAINS: 1,
  TEXT_NOT_CONTAINS: 1,
  TEXT_STARTS_WITH: 1,
  TEXT_ENDS_WITH: 1,
  TEXT_EQ: 1,
  DATE_EQ: 1,
  DATE_BEFORE: 1,
  DATE_AFTER: 1,
  BLANK: 0,
  NOT_BLANK: 0,
  CUSTOM_FORMULA: 1,
}

const isFormula = (text: string): boolean => text.length > 1 && text.startsWith('=')

// The number a condition is given, which may be no date, undefined for other text.
function numberGiven(text: string): number | undefined {
  const { value, format } = typedValue(text, NaN)
  const moment = ['DATE', 'TIME', 'DATE_TIME'].includes(format?.type ?? '')
  return decimalOf(text) ?? (moment ? undefined : asNum(value.numberValue))
}

/**
 * Why Sheets refuses a condition, null when it takes it.
 *
 * @param where what the condition is for, as the refusal says it.
 */
export function conditionRefused(
  tab: SheetTab,
  condition: JsonObj,
  where: string,
  at: At,
): Reply | null {
  const type = asStr(condition.type)
  if (type === undefined) return invalid(at, 'No conditionType specified.')
  const needed = VALUES[type]
  if (needed === undefined)
    return invalid(at, `ConditionType '${type}' is not supported in ${where}.`)
  const values = asObjArr(condition.values)
  if (values.length !== needed) {
    const needs = [
      'no ConditionValues',
      'exactly one ConditionValue',
      'exactly two ConditionValues',
    ]
    const were = values.length === 1 ? 'value was' : 'values were'
    return invalid(
      at,
      `ConditionType '${type}' requires ${needs[needed] ?? ''}, ` +
        `but ${String(values.length)} ${were} supplied.`,
    )
  }
  if (type.startsWith('DATE_')) return invalid(at, `Unsupported condition: ${type}`)
  for (const { userEnteredValue } of values) {
    const text = asStr(userEnteredValue) ?? ''
    if (text === '' && type.startsWith('NUMBER_')) return INTERNAL
    // Only a filter's formula may name another tab.
    const ok = isFormula(text)
      ? isReadable(tab, text) && (where === 'filters' || !namesOther(tab, text))
      : type.startsWith('TEXT_') || (type.startsWith('NUMBER_') && numberGiven(text) !== undefined)
    if (!ok)
      return invalid(
        at,
        `Invalid ConditionValue.userEnteredValue: ${text} for ConditionType: ${type}`,
      )
  }
  return null
}

/**
 * Whether a cell meets a condition, as live Sheets had it on 2026-12-28.
 *
 * @param cell the cell's effectiveValue and formattedValue.
 * @param worked what a formula of the condition gives for the cell.
 */
export function holds(
  condition: JsonObj,
  cell: JsonObj,
  worked: (formula: string) => JsonObj,
): boolean {
  const type = asStr(condition.type) ?? ''
  const given = asObjArr(condition.values).map(({ userEnteredValue }): JsonObj => {
    const text = asStr(userEnteredValue) ?? ''
    if (isFormula(text)) return worked(text)
    return type.startsWith('TEXT_')
      ? { stringValue: text }
      : { numberValue: numberGiven(text) ?? NaN }
  })
  const value = asObj(cell.effectiveValue)
  const failed = value.errorValue !== undefined
  const [low = null, high = null] = given.map(plainOf)
  if (type === 'CUSTOM_FORMULA') return low === true || (typeof low === 'number' && low !== 0)
  const broken = given.some((one) => one.errorValue !== undefined)
  if (type === 'TEXT_NOT_CONTAINS')
    return failed || broken || !textHolds('TEXT_CONTAINS', cell, low)
  if (failed || broken) return false
  if (type.startsWith('TEXT_')) return textHolds(type, cell, low)
  const own = plainOf(value)
  const blank = own === null || own === ''
  if (type === 'BLANK') return blank
  if (type === 'NOT_BLANK') return !blank
  const equal = blank || low === null ? blank && low === null : compared(own, low) === 0
  if (type === 'NUMBER_EQ') return equal
  if (type === 'NUMBER_NOT_EQ') return !equal
  if (blank) return false
  if (type.endsWith('BETWEEN')) {
    const [a, b] = [compared(own, low), compared(own, high)]
    const between = Math.min(a, b) <= 0 && Math.max(a, b) >= 0
    return between === (type === 'NUMBER_BETWEEN')
  }
  // Text is not told apart from a number by being more than it.
  if (typeof low === 'number' && typeof own !== 'number') return false
  const order = compared(own, low)
  if (order === 0) return type.endsWith('_EQ')
  return type.startsWith('NUMBER_GREATER') ? order > 0 : order < 0
}

// Compares with the text a cell shows, whatever its case. Only whether a text
// is in it is asked of a formula's number.
function textHolds(type: string, cell: JsonObj, given: Scalar): boolean {
  if (typeof given === 'boolean' || (typeof given === 'number' && type !== 'TEXT_CONTAINS'))
    return false
  const shown = (asStr(cell.formattedValue) ?? '').toLowerCase()
  const text = (typeof given === 'number' ? plainNumber(given) : (given ?? '')).toLowerCase()
  if (type === 'TEXT_EQ') return shown === text
  if (shown === '') return false
  if (type === 'TEXT_STARTS_WITH') return shown.startsWith(text)
  return type === 'TEXT_ENDS_WITH' ? shown.endsWith(text) : shown.includes(text)
}

/** What the formulas of a condition give for a cell, written for the first cell it is over. */
export const workedFor =
  (evaluator: FormulaEvaluator, tab: SheetTab, row: number, col: number, down: number, right = 0) =>
  (formula: string): JsonObj =>
    evaluator.formula(copiedFormula(formula, down, right), tab, row, col)

// The format the first rule covering a cell applies, if its condition holds
// there. A later rule never adds to an earlier one's. Gradient rules are not
// modeled.
export function ruleFormat(
  tab: SheetTab,
  row: number,
  col: number,
  value: JsonObj,
  evaluator: FormulaEvaluator,
): JsonObj | undefined {
  for (const rule of tab.conditionalFormats) {
    const over = asObjArr(rule.ranges).map((r) => boundsOf(r, tab))
    if (!isObj(rule.booleanRule) || !over.some((b) => covers(b, row, col))) continue
    const boolean = rule.booleanRule
    const { top = 0, left = 0 } = over[0] ?? {}
    const worked = workedFor(evaluator, tab, row, col, row - top, col - left)
    if (holds(asObj(boolean.condition), value, worked)) return asObj(boolean.format)
  }
  return undefined
}

export function renderRule(rule: JsonObj, tab: SheetTab): JsonObj {
  return { ...rule, ranges: asObjArr(rule.ranges).map((r) => rangeOn(r, tab)) }
}

// All a conditional rule may format; the live API refuses a rule that
// reaches for anything else.
const RULE_FORMAT = new Set(['backgroundColor', 'backgroundColorStyle', 'textFormat'])
const RULE_TEXT = new Set([
  'bold',
  'italic',
  'strikethrough',
  'foregroundColor',
  'foregroundColorStyle',
])
const RULE_LIMIT =
  'ConditionalFormatRule.format only supports bold, italic, strikethrough, foreground color ' +
  'and background color.'

// The rule lands at `index` among its tab's rules, or last when the index
// runs past them, which the live API accepts.
export function addConditionalFormatRule(
  sheet: Spreadsheet,
  body: JsonObj,
  at: At,
): JsonObj | Reply {
  const rule = canonical(asObj(body.rule), CONDITIONAL_RULE)
  const ranges = asObjArr(rule.ranges)
  if (ranges.length === 0) return invalid(at, 'ConditionalFormatRule must have at least one range.')
  const rects = ranges.map((range) => rectOf(sheet, range, at))
  const bad = rects.find(isReply)
  if (bad !== undefined) return bad
  const [rect, ...others] = rects as [Rect, ...Rect[]]
  if (others.some(({ tab }) => tab !== rect.tab))
    return invalid(at, 'ConditionalFormatRule.ranges must all be on the same grid')
  // Read as sent, since the canonical rule leaves out an empty one.
  const { booleanRule, gradientRule } = asObj(body.rule)
  if (!isObj(booleanRule) && !isObj(gradientRule))
    return invalid(at, 'ConditionalFormatRule must have either booleanRule or gradientRule set.')
  const refused = isObj(booleanRule)
    ? conditionRefused(rect.tab, asObj(booleanRule.condition), 'conditional formats', at)
    : null
  if (refused !== null) return refused
  const format = asObj(asObj(rule.booleanRule).format)
  const allowed =
    Object.keys(format).every((k) => RULE_FORMAT.has(k)) &&
    Object.keys(asObj(format.textFormat)).every((k) => RULE_TEXT.has(k))
  if (!allowed) return invalid(at, RULE_LIMIT)
  rule.ranges = ranges.map(storedRange)
  const rules = rect.tab.conditionalFormats
  rules.splice(Math.min(Math.max(asNum(body.index) ?? 0, 0), rules.length), 0, rule)
  return {}
}

export function deleteConditionalFormatRule(
  sheet: Spreadsheet,
  body: JsonObj,
  at: At,
): JsonObj | Reply {
  const sheetId = asNum(body.sheetId) ?? 0
  const tab = gridOf(sheet, sheetId, at)
  if (isReply(tab)) return tab
  const index = asNum(body.index) ?? 0
  const rule = index >= 0 ? tab.conditionalFormats[index] : undefined
  if (rule === undefined) {
    return invalid(
      at,
      `No conditional format on sheet: ${String(sheetId)} at index: ${String(index)}`,
    )
  }
  tab.conditionalFormats.splice(index, 1)
  return { deleteConditionalFormatRule: { rule: renderRule(rule, tab) } }
}

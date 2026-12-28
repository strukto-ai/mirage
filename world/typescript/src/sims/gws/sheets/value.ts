import type { SheetTab } from '../store/types.ts'
import { asObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { formatNumber, formatText, generalNumber } from './number.ts'
import { ERRORS, decimalOf } from './typed.ts'

export function inputValue(value: string | number | boolean, option = 'USER_ENTERED'): JsonObj {
  if (typeof value === 'number') return { numberValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (option === 'RAW') return { stringValue: value }
  if (value.startsWith("'")) return { stringValue: value.slice(1) }
  if (value.startsWith('=')) return { formulaValue: value }
  const trimmed = value.trim()
  if (/^(true|false)$/i.test(trimmed)) return { boolValue: trimmed.toLowerCase() === 'true' }
  const number = decimalOf(trimmed)
  return number === null ? { stringValue: value } : { numberValue: number }
}

export function enteredValue(tab: SheetTab, key: string): JsonObj {
  if (!tab.cells.has(key) || tab.cells.get(key) === '') return {}
  return tab.props.get(key)?.userEnteredValue === undefined
    ? inputValue(tab.cells.get(key) ?? '')
    : asObj(tab.props.get(key)?.userEnteredValue)
}

export function formattedValue(value: JsonObj, numberFormat: JsonObj = {}): string {
  if (typeof value.numberValue === 'number')
    return formatNumber(value.numberValue, numberFormat) ?? generalNumber(value.numberValue)
  if (typeof value.boolValue === 'boolean') return value.boolValue ? 'TRUE' : 'FALSE'
  if (typeof value.stringValue === 'string') return formatText(value.stringValue, numberFormat)
  if (value.errorValue !== undefined)
    return ERRORS[String(asObj(value.errorValue).type)] ?? '#ERROR!'
  return ''
}

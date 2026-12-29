import type { SheetTab } from '../store/types.ts'
import { asBool, asNum, asObj, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { CELL_LIKE, cellsOf } from './a1.ts'
import { formulaNumber, joinedNumber, plainNumber, roundHalfUp, subnormalText } from './number.ts'
import { CELLS, QUALIFIER, tidyReferences, titleOf } from './refs.ts'
import type { Bounds } from './request.ts'
import { ERRORS, decimalOf, errorNamed, keptNumber, typedValue } from './typed.ts'
import { enteredValue } from './value.ts'

export type Scalar = string | number | boolean | null

// The cells a reference names, each worked out when it is read. A side the
// grid ends is as long as the grid, and nothing is read past `last`.
interface Cells extends Bounds {
  tab: SheetTab
  last: { row: number; col: number }
}
type Value = Scalar | Cells

interface Place {
  tab: SheetTab
  row: number
  col: number
}

class FormulaError extends Error {
  constructor(
    readonly kind: string,
    message = '',
  ) {
    super(message)
  }
}

const UNPARSED = 'Formula parse error.'
const IMAGINARY = 'POWER evaluates to an imaginary number.'
const TOO_LARGE = 'Numeric value is greater than 1.79769E+308 and cannot be displayed properly.'

function scalarOf(value: JsonObj): Scalar {
  if (value.errorValue !== undefined) {
    const { type, message } = asObj(value.errorValue)
    throw new FormulaError(asStr(type) ?? '', asStr(message))
  }
  return plainOf(value)
}

/** What a value that is no error holds, null for a blank. */
export const plainOf = (value: JsonObj): Scalar =>
  asNum(value.numberValue) ?? asBool(value.boolValue) ?? asStr(value.stringValue) ?? null

// The number a text says when a calculation takes it, as if it were typed.
// shortcut: a date that names no year is no number here, whatever year it is.
const spoken = (text: string): number | undefined =>
  decimalOf(text) ?? asNum(typedValue(text, NaN).value.numberValue)

// Numbers come before text and text before booleans; a blank is the empty one
// of whatever it is compared with, and case never counts.
export function compared(left: Scalar, right: Scalar): number {
  const empty = (other: Scalar): Scalar =>
    typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0
  const [a, b] = [left ?? empty(right), right ?? empty(left)]
  const rank = (v: Scalar): number => ['number', 'string', 'boolean'].indexOf(typeof v)
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  if (typeof a === 'string' && typeof b === 'string')
    return a.toLowerCase() < b.toLowerCase() ? -1 : Number(a.toLowerCase() > b.toLowerCase())
  if (typeof a === 'number' && typeof b === 'number' && formulaNumber(a) === formulaNumber(b))
    return 0
  return Number(a) - Number(b)
}

// A number less than zero has a real root only where the root is odd.
function raised(value: number, exponent: number): number {
  if (value >= 0 || Number.isInteger(exponent)) return value ** exponent
  const root = 1 / exponent
  if (Math.abs(root - Math.round(root)) > 1e-9 || Math.round(root) % 2 === 0)
    throw new FormulaError('NUM', IMAGINARY)
  return -((-value) ** exponent)
}

const isDay = (format: JsonObj | undefined): boolean =>
  format?.type === 'DATE' || format?.type === 'DATE_TIME'

function extended(value: Scalar): JsonObj {
  if (value === null) return {}
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  return { numberValue: value === 0 ? 0 : value }
}

interface Extent {
  rows: number
  cols: number
  // The last row and column with anything written.
  lastRow: number
  lastCol: number
}

// Thrown to work out first a cell that is too far down a chain of formulas.
class TooDeep extends Error {
  constructor(
    readonly at: readonly [tab: SheetTab, row: number, col: number],
    readonly parents: string[],
  ) {
    super('Formula chain is worked out from its far end.')
  }
}

// Unwind only as far as the cell that closed the loop. Its callers can
// still handle the resulting #REF! like any other cell error.
class CircularReference extends Error {
  constructor(readonly start: string) {
    super('Circular dependency detected.')
  }
}

const CIRCULAR: JsonObj = {
  errorValue: {
    type: 'REF',
    message:
      'Circular dependency detected. To resolve with iterative calculation, see File > Settings.',
  },
}

const DEPTH = 64
const NESTING = 256

/** Read-scoped grid bounds and memo; each root cell gets its own work budget. */
export class FormulaEvaluator {
  private readonly active = new Set<string>()
  // A deep chain is evaluated in pieces. Earlier pieces still belong to the same path.
  private readonly suspended = new Set<string>()
  private readonly memo = new Map<string, JsonObj>()
  // The number format each formula takes from what it reads.
  private readonly formats = new Map<string, JsonObj>()
  private steps = 0
  // The parentheses open in every formula being worked out.
  nesting = 0
  // Whether the last root cell spent its budget, and the memo holds what only that gave.
  stale = false
  private readonly bounds = new Map<SheetTab, Extent>()
  constructor(private readonly tabs: readonly SheetTab[]) {}

  private gridSize(tab: SheetTab): Extent {
    const cached = this.bounds.get(tab)
    if (cached !== undefined) return cached
    const size = { rows: tab.rows, cols: tab.cols, lastRow: -1, lastCol: -1 }
    for (const key of tab.cells.keys()) {
      const [row = 0, col = 0] = key.split(',').map(Number)
      size.lastRow = Math.max(size.lastRow, row)
      size.lastCol = Math.max(size.lastCol, col)
    }
    this.bounds.set(tab, size)
    return size
  }

  tick(): void {
    this.steps += 1
    if (this.steps <= 100_000) return
    this.stale = true
    throw new FormulaError('ERROR', 'Formula evaluation limit exceeded.')
  }

  cell(tab: SheetTab, row: number, col: number): JsonObj {
    return this.active.size > 0
      ? this.worked(tab, row, col)
      : this.rooted(() => this.worked(tab, row, col))
  }

  /** What a formula that is in no cell gives, read as if it stood in one. */
  formula(text: string, tab: SheetTab, row: number, col: number): JsonObj {
    return this.rooted(() => this.result(text, { tab, row, col }, ''))
  }

  private rooted(work: () => JsonObj): JsonObj {
    this.steps = 0
    if (this.stale) {
      this.memo.clear()
      this.formats.clear()
      this.stale = false
    }
    const waiting: TooDeep[] = []
    for (;;) {
      const next = waiting.at(-1)
      try {
        const value = next === undefined ? work() : this.worked(...next.at)
        if (next === undefined) return value
        waiting.pop()
        for (const id of next.parents) this.suspended.delete(id)
      } catch (error) {
        if (error instanceof CircularReference && this.suspended.has(error.start)) {
          const path = [...this.suspended]
          for (const id of path.slice(path.indexOf(error.start))) this.memo.set(id, CIRCULAR)
          continue
        }
        if (!(error instanceof TooDeep)) throw error
        for (const id of error.parents) this.suspended.add(id)
        waiting.push(error)
      }
    }
  }

  private worked(tab: SheetTab, row: number, col: number): JsonObj {
    const key = `${String(row)},${String(col)}`
    const id = `${String(tab.sheetId)}:${key}`
    const entered = enteredValue(tab, key)
    if (typeof entered.formulaValue !== 'string') return entered
    const cached = this.memo.get(id)
    if (cached !== undefined) return cached
    if (this.active.has(id) || this.suspended.has(id)) throw new CircularReference(id)
    if (this.active.size >= DEPTH || (this.active.size > 0 && this.nesting > NESTING))
      throw new TooDeep([tab, row, col], [...this.active])
    const value = this.result(entered.formulaValue, { tab, row, col }, id)
    this.memo.set(id, value)
    return value
  }

  private result(text: string, at: Place, id: string): JsonObj {
    this.active.add(id)
    try {
      this.tick()
      const parser = new Parser(text, this, at)
      const value = extended(parser.scalar(parser.parse()()))
      if (parser.format !== undefined) this.formats.set(id, parser.format)
      return value
    } catch (error) {
      if (error instanceof CircularReference) {
        this.memo.set(id, CIRCULAR)
        if (id !== error.start) throw error
        return CIRCULAR
      }
      if (!(error instanceof FormulaError)) throw error
      const { kind, message } = error
      return { errorValue: { type: kind, ...(message === '' ? {} : { message }) } }
    } finally {
      this.active.delete(id)
    }
  }

  /** The number format a cell is shown in: its own, or the one its formula takes; {} for none. */
  format(tab: SheetTab, row: number, col: number): JsonObj {
    const key = `${String(row)},${String(col)}`
    const own = asObj(tab.props.get(key)?.userEnteredFormat).numberFormat
    return own === undefined
      ? (this.formats.get(`${String(tab.sheetId)}:${key}`) ?? {})
      : asObj(own)
  }

  reference(current: SheetTab, name: string | undefined, text: string): Cells {
    const tab =
      name === undefined
        ? current
        : this.tabs.find((t) => t.title.toLowerCase() === name.toLowerCase())
    if (tab === undefined) throw new FormulaError('REF', `Unresolved sheet name '${name ?? ''}'.`)
    const { rows, cols, lastRow, lastCol } = this.gridSize(tab)
    const cells = cellsOf(text)
    if (cells === null) throw new FormulaError('ERROR', UNPARSED)
    const [bottom, right] = [cells.endRow ?? rows - 1, cells.endCol ?? cols - 1]
    return {
      tab,
      top: cells.startRow,
      left: cells.startCol,
      bottom: bottom + 1,
      right: right + 1,
      // An open end reaches the last cell written, past which there is nothing.
      last: {
        row: cells.endRow === null ? lastRow : Math.min(bottom, rows - 1),
        col: cells.endCol === null ? lastCol : Math.min(right, cols - 1),
      },
    }
  }

  *read({ tab, top, left, last }: Cells): Generator<JsonObj> {
    for (let row = top; row <= last.row; row += 1) {
      for (let col = left; col <= last.col; col += 1) {
        this.tick()
        yield this.cell(tab, row, col)
      }
    }
  }
}

const QUALIFIED = new RegExp(`^${QUALIFIER}`)
const REFERENCED = new RegExp(`^${CELLS}`)
const ERROR = new RegExp(`^(?:${Object.values(ERRORS).join('|').replaceAll('?', '\\?')})`)

// How many arguments each function takes.
const FUNCTIONS: Record<string, [least: number, most: number]> = {
  SUM: [1, Infinity],
  AVERAGE: [1, Infinity],
  MIN: [1, Infinity],
  MAX: [1, Infinity],
  COUNT: [1, Infinity],
  ROUND: [1, 2],
  IF: [2, 3],
}
// Some of the functions Sheets has and this mock does not, so it says so.
const UNMODELED = new Set(
  'ABS AND ARRAYFORMULA CONCATENATE COUNTA COUNTIF FALSE IFERROR INT LEN MOD NA NOT OR SQRT SUMIF TODAY TRUE UPPER VLOOKUP'.split(
    ' ',
  ),
)
const OPERATORS: Record<string, string> = {
  '+': 'ADD',
  '-': 'MINUS',
  '*': 'MULTIPLY',
  '/': 'DIVIDE',
}
const EVERY = 'To get the values for the entire range use the ARRAYFORMULA function.'

type Work = () => Value

/** Deliberately bounded grammar; unsupported syntax never executes host code. */
class Parser {
  private at = 0
  private depth = 0
  private readonly text: string
  // The number format of what was worked out last, passed on as live Sheets does (2026-12-28).
  format: JsonObj | undefined
  constructor(
    formula: string,
    private readonly evaluator: FormulaEvaluator,
    private readonly own: Place,
  ) {
    // Only a `+` starts a formula too, and is then its first sign.
    this.text = formula.startsWith('=') ? formula.slice(1) : formula.startsWith('+') ? formula : ''
  }

  private take(pattern: RegExp): string | undefined {
    this.textSpace()
    const found = pattern.exec(this.text.slice(this.at))?.[0]
    if (found !== undefined) this.at += found.length
    return found
  }

  private textSpace(): void {
    while (/\s/.test(this.text[this.at] ?? '') && this.at < this.text.length) this.at += 1
  }

  /** Reads the whole formula, whose value the work it gives then finds. */
  parse(): Work {
    if (this.text.length > 10_000) throw new FormulaError('ERROR', 'Formula is too long.')
    const work = this.comparison()
    this.textSpace()
    if (this.at !== this.text.length) throw new FormulaError('ERROR', UNPARSED)
    return work
  }

  // One value: of a column of cells the one in the formula's row, of a row of
  // them the one in its column.
  scalar(value: Value): Scalar {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new FormulaError('NUM', TOO_LARGE)
    if (value === null || typeof value !== 'object') return value
    const { tab, top, left, bottom, right } = value
    const [tall, wide] = [bottom - top > 1, right - left > 1]
    if (tall && wide)
      throw new FormulaError('VALUE', `A matching value could not be found. ${EVERY}`)
    const [row, col] = [tall ? this.own.row : top, wide ? this.own.col : left]
    if (row < top || row >= bottom || col < left || col >= right)
      throw new FormulaError(
        'VALUE',
        `The default output of this reference is a single cell in the same ${tall ? 'row' : 'column'} ` +
          `but a matching value could not be found. ${EVERY}`,
      )
    const found = scalarOf(this.evaluator.cell(tab, row, col))
    this.formatOf(tab, row, col)
    return found
  }

  private formatOf(tab: SheetTab, row: number, col: number): void {
    const format = this.evaluator.format(tab, row, col)
    this.format = Object.keys(format).length === 0 ? undefined : format
  }

  private numeric(value: Value, name: string, place: number): number {
    const v = this.scalar(value)
    if (v === null || v === '') return 0
    if (typeof v === 'boolean') return Number(v)
    const number = typeof v === 'number' ? v : spoken(v)
    if (number === undefined)
      throw new FormulaError(
        'VALUE',
        `Function ${name} parameter ${String(place)} expects number values. ` +
          `But '${String(v)}' is a text and cannot be coerced to a number.`,
      )
    if (!Number.isFinite(number)) throw new FormulaError('NUM', TOO_LARGE)
    return number
  }

  // A value as `&` joins it: unformatted, whatever its cell shows.
  private textOf(value: Value): string {
    const v = this.scalar(value)
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
    return typeof v === 'number' ? joinedNumber(v) : (v ?? '')
  }

  // The operators found of one precedence, each with what it applies to.
  private chain(operator: RegExp, operand: () => Work): [string, Work][] {
    const out: [string, Work][] = []
    let found: string | undefined
    while ((found = this.take(operator)) !== undefined) out.push([found, operand()])
    return out
  }

  private comparison(): Work {
    const first = this.joined()
    const rest = this.chain(/^(?:<=|>=|<>|[<>=])/, () => this.joined())
    if (rest.length === 0) return first
    return () => {
      let value = first()
      for (const [op, next] of rest) {
        const order = compared(this.scalar(value), this.scalar(next()))
        if (op === '=' || op === '<>') value = (order === 0) === (op === '=')
        else
          value = (op.endsWith('=') && order === 0) || (op.startsWith('<') ? order < 0 : order > 0)
      }
      this.format = undefined
      return value
    }
  }

  private joined(): Work {
    const first = this.expression()
    const rest = this.chain(/^&/, () => this.expression())
    if (rest.length === 0) return first
    return () => {
      const parts = [first, ...rest.map(([, next]) => next)].map((part) => this.textOf(part()))
      this.format = undefined
      return parts.join('')
    }
  }

  private expression(): Work {
    const first = this.product()
    const rest = this.chain(/^[+-]/, () => this.product())
    return this.calculated(first, rest, (op, left, right) => {
      const days = op === '-' && isDay(left) && isDay(right)
      return days ? undefined : (left ?? right)
    })
  }

  private product(): Work {
    const first = this.power()
    const rest = this.chain(/^[*/]/, () => this.power())
    return this.calculated(first, rest, (op, left, right) => {
      const amounts = [left, right].filter((one) => one !== undefined && one.type !== 'PERCENT')
      return op === '/' && amounts.length === 2 ? undefined : amounts[0]
    })
  }

  private calculated(
    first: Work,
    rest: [string, Work][],
    formatOf: (
      op: string,
      left: JsonObj | undefined,
      right: JsonObj | undefined,
    ) => JsonObj | undefined,
  ): Work {
    if (rest.length === 0) return first
    return () => {
      let value = first()
      for (const [op, next] of rest) {
        const name = OPERATORS[op] ?? op
        const left = this.numeric(value, name, 1)
        const format = this.format
        const right = this.numeric(next(), name, 2)
        this.format = formatOf(op, format, this.format)
        if (op === '/' && right === 0)
          throw new FormulaError('DIVIDE_BY_ZERO', 'Function DIVIDE parameter 2 cannot be zero.')
        if (op === '+') value = left + right
        else if (op === '-') value = left - right
        else value = op === '*' ? left * right : left / right
      }
      return value
    }
  }

  private power(): Work {
    const base = this.primary()
    if (this.take(/^\^/) === undefined) return base
    const exponent = this.deeper(() => this.power())
    return () => {
      const value = this.numeric(base(), 'POWER', 1)
      const { format } = this
      const powered = raised(value, this.numeric(exponent(), 'POWER', 2))
      this.format = format
      return powered
    }
  }

  private deeper(parse: () => Work): Work {
    this.depth += 1
    if (this.depth > 128) throw new FormulaError('ERROR', 'Formula nesting limit exceeded.')
    const work = parse()
    this.depth -= 1
    return () => {
      this.evaluator.tick()
      this.evaluator.nesting += 1
      try {
        return work()
      } finally {
        this.evaluator.nesting -= 1
      }
    }
  }

  private primary(): Work {
    return this.deeper(() => {
      const atom = this.atom()
      return this.take(/^%/) === undefined
        ? atom
        : () => this.numeric(atom(), 'UNARY_PERCENT', 1) / 100
    })
  }

  private atom(): Work {
    const plain = (value: Scalar) => (): Scalar => {
      this.format = undefined
      return value
    }
    const sign = this.take(/^[+-]/)
    if (sign !== undefined) {
      const signed = this.primary()
      return sign === '+' ? signed : () => -this.numeric(signed(), 'UNARY_MINUS', 1)
    }
    if (this.take(/^\{/) !== undefined)
      throw new FormulaError('ERROR', 'This mock of Sheets does not have arrays.')
    if (this.take(/^\(/) !== undefined) {
      const inner = this.comparison()
      this.close()
      return inner
    }
    const quoted = this.take(/^"(?:[^"]|"")*"/)
    if (quoted !== undefined) return plain(quoted.slice(1, -1).replaceAll('""', '"'))
    const error = this.take(ERROR)
    if (error !== undefined)
      return () => {
        throw new FormulaError(errorNamed(error) ?? 'ERROR')
      }
    const qualifier = this.take(QUALIFIED)
    const cells = this.take(REFERENCED)
    if (cells !== undefined) {
      const title = qualifier === undefined ? undefined : titleOf(qualifier)
      return () => {
        this.format = undefined
        return this.evaluator.reference(this.own.tab, title, cells.replace(/[\s$]/g, ''))
      }
    }
    const number = this.take(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/)
    if (number !== undefined) {
      const literal = keptNumber(number)
      if (!Number.isFinite(literal)) throw new FormulaError('ERROR', UNPARSED)
      return plain(literal)
    }
    const name = this.take(/^[A-Za-z_][A-Za-z0-9_.]*/)
    if (name === undefined || qualifier !== undefined) throw new FormulaError('ERROR', UNPARSED)
    const upper = name.toUpperCase()
    if (this.take(/^\(/) !== undefined) {
      const args = this.arguments()
      if (this.take(/^\(/) === undefined) return () => this.called(name, args)
      this.arguments()
      return () => {
        throw new FormulaError('N_A', 'Invalid call to non-function.')
      }
    }
    if (CELL_LIKE.test(name)) throw new FormulaError('ERROR', UNPARSED)
    if (upper === 'TRUE' || upper === 'FALSE') return plain(upper === 'TRUE')
    return () => {
      throw new FormulaError('NAME', `Unknown range name: '${upper}'.`)
    }
  }

  private close(): void {
    if (this.take(/^\)/) === undefined) throw new FormulaError('ERROR', UNPARSED)
  }

  // The arguments of a call up to the parenthesis that closes it, null for a blank one.
  private arguments(): (Work | null)[] {
    const out: (Work | null)[] = []
    if (this.take(/^\)/) !== undefined) return out
    do {
      this.textSpace()
      out.push(/^[,)]/.test(this.text.slice(this.at, this.at + 1)) ? null : this.comparison())
    } while (this.take(/^,/) !== undefined)
    this.close()
    return out
  }

  private called(given: string, args: readonly (Work | null)[]): Value {
    const name = given.toUpperCase()
    const [least, most] = FUNCTIONS[name] ?? []
    if (least === undefined || most === undefined)
      throw new FormulaError(
        'NAME',
        UNMODELED.has(name)
          ? `This mock of Sheets does not have the function ${name}.`
          : `Unknown function: '${given}'.`,
      )
    if (args.length < least || args.length > most) {
      const expected =
        most === Infinity
          ? `at least ${String(least)}`
          : `between ${String(least)} and ${String(most)}`
      throw new FormulaError(
        'N_A',
        `Wrong number of arguments to ${name}. Expected ${expected} arguments, ` +
          `but got ${String(args.length)} arguments.`,
      )
    }
    this.format = undefined
    if (name === 'IF') return this.chosen(args)
    return name === 'ROUND' ? this.rounded(args) : this.totalled(name, args)
  }

  // SUM, AVERAGE, MIN, MAX or COUNT, in the format of what it reads first. A
  // blank argument is a zero, and only a count passes over an error.
  private totalled(name: string, args: readonly (Work | null)[]): number {
    const numbers: number[] = []
    let first: JsonObj | undefined
    // For overlapping cycles the first loop found determines which cells
    // report #REF!. Sheets visits COUNT arguments right to left, but reads
    // a single range in grid order.
    const ordered = name === 'COUNT' ? [...args].reverse() : args
    for (const [i, arg] of ordered.entries()) {
      this.format = undefined
      try {
        const value = arg === null ? 0 : arg()
        if (value !== null && typeof value === 'object') {
          for (const cell of this.evaluator.read(value)) {
            if (name !== 'COUNT') scalarOf(cell)
            if (typeof cell.numberValue === 'number') numbers.push(cell.numberValue)
          }
          this.formatOf(value.tab, value.top, value.left)
        } else if (name !== 'COUNT') {
          if (value !== null) numbers.push(this.numeric(value, name, i + 1))
        } else {
          const one = this.scalar(value)
          if (typeof one === 'string' ? spoken(one) !== undefined : one !== null) numbers.push(0)
        }
      } catch (error) {
        if (name !== 'COUNT' || !(error instanceof FormulaError) || this.evaluator.stale)
          throw error
      }
      first ??= this.format
    }
    this.format = name === 'COUNT' ? undefined : first
    if (name === 'COUNT') return numbers.length
    if (name === 'AVERAGE' && numbers.length === 0)
      throw new FormulaError(
        'DIVIDE_BY_ZERO',
        'Evaluation of function AVERAGE caused a divide by zero error.',
      )
    if (name === 'MIN') return numbers.length === 0 ? 0 : numbers.reduce((a, b) => Math.min(a, b))
    if (name === 'MAX') return numbers.length === 0 ? 0 : numbers.reduce((a, b) => Math.max(a, b))
    const sum = numbers.reduce((a, b) => a + b, 0)
    return name === 'AVERAGE' ? sum / numbers.length : sum
  }

  // ROUND, in the format of what it rounds.
  private rounded([of, to]: readonly (Work | null | undefined)[]): number {
    const value = this.numeric(of?.() ?? null, 'ROUND', 1)
    const { format } = this
    const places = Math.trunc(this.numeric(to?.() ?? null, 'ROUND', 2))
    this.format = format
    return roundHalfUp(value, Math.max(-308, Math.min(308, places)))
  }

  // Only the branch IF takes is worked out, so an error in the other is none of its own.
  private chosen([test, then, otherwise]: readonly (Work | null | undefined)[]): Value {
    const given = this.scalar(test?.() ?? null)
    const text = typeof given === 'string' ? given.toUpperCase() : ''
    if (!['', 'TRUE', 'FALSE'].includes(text))
      throw new FormulaError(
        'VALUE',
        'Function IF parameter 1 expects boolean values. ' +
          `But '${String(given)}' is a text and cannot be coerced to a boolean.`,
      )
    const holds = typeof given === 'string' ? text === 'TRUE' : Boolean(given)
    this.format = undefined
    if (holds) return then?.() ?? null
    return otherwise === undefined ? false : (otherwise?.() ?? null)
  }
}

const NUMBER = String.raw`(?<![\w.$])(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`
const NUMBERS = new RegExp(
  `"(?:[^"]|"")*"|(?:${QUALIFIER})?${CELLS}|'(?:[^']|'')*'|(${NUMBER})`,
  'g',
)

/** Whether Sheets can read a formula, whatever it gives. */
export function isReadable(tab: SheetTab, formula: string): boolean {
  try {
    new Parser(formula, new FormulaEvaluator([]), { tab, row: 0, col: 0 }).parse()
    return true
  } catch (error) {
    if (error instanceof FormulaError) return false
    throw error
  }
}

/** Render very small literals only on read, so their displayed zeros never enter arithmetic. */
export function displayedFormula(formula: string): string {
  if (!formula.includes('E-')) return formula
  return formula.replace(NUMBERS, (text: string, number?: string) =>
    number === undefined ? text : (subnormalText(Number(number)) ?? text),
  )
}

function storedFormula(tabs: readonly SheetTab[], formula: string): string {
  const kept = formula
    .trimEnd()
    .replace(/^=\n/, '= ')
    .replace(NUMBERS, (text: string, number: string | undefined) => {
      const kept = keptNumber(number ?? '')
      return number === undefined || !Number.isFinite(kept) ? text : plainNumber(kept)
    })
  return tidyReferences(tabs, kept)
}

// A column can reuse an expression's spelling with either the same cells or
// the same relative references. Keep the new references, including qualifiers.
// Whitespace matters when it changes where a reference starts.
const TOKENS = new RegExp(
  String.raw`"(?:[^"]|"")*"|(?<![\w.$!'])(${QUALIFIER})?(${CELLS})|[A-Za-z_][\w.]*(?=\s*\()|([A-Za-z_][\w.]*)|\s+`,
  'g',
)

/** Index existing formulas once per write, for both values and grid updates. */
export function formulaWriter(
  tabs: readonly SheetTab[],
  tab: SheetTab,
): (key: string, formula: string) => string {
  const exact = new Map<string, string[]>()
  const relative = new Map<string, string[]>()
  function remember(key: string, formula: string): string {
    const [row = 0, col = 0] = key.split(',').map(Number)
    const refs: string[] = []
    const fixed: string[] = []
    const offsets: string[] = []
    const pieces: string[] = []
    let from = 0
    const body = formula
      .slice(1)
      .replace(
        TOKENS,
        (
          text: string,
          qualifier: string | undefined,
          cells: string | undefined,
          name: string | undefined,
          at: number,
        ) => {
          if (cells === undefined) return name?.toUpperCase() ?? text.trim()
          pieces.push(formula.slice(from, at + 1))
          from = at + 1 + text.length
          refs.push(text)
          fixed.push(cells)
          offsets.push(
            cells.replace(/\$?\d+/g, (n) => (n.startsWith('$') ? n : String(Number(n) - row))),
          )
          return JSON.stringify([at, qualifier === undefined ? tab.title : titleOf(qualifier)])
        },
      )
    pieces.push(formula.slice(from))
    const id = JSON.stringify([col, body, fixed])
    const pattern = JSON.stringify([col, body, offsets])
    const prior = exact.get(id) ?? relative.get(pattern)
    const kept = prior ?? pieces
    exact.set(id, kept)
    relative.set(pattern, kept)
    return prior === undefined ? formula : prior.map((part, i) => part + (refs[i] ?? '')).join('')
  }
  let ready = false
  return (key, formula) => {
    if (!isReadable(tab, formula)) return formula
    if (!ready) {
      for (const [at, text] of tab.cells) {
        if (!text.startsWith('=') && !text.startsWith('+')) continue
        const { formulaValue } = enteredValue(tab, at)
        if (typeof formulaValue === 'string' && isReadable(tab, formulaValue))
          remember(at, formulaValue)
      }
      ready = true
    }
    return remember(key, storedFormula(tabs, formula))
  }
}

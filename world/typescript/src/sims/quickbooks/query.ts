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

import { arr, obj, str } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { instant, isDay } from './books.ts'
import type { Books, Fields, Row } from './books.ts'
import { Fault, badProperty, unsupported } from './faults.ts'
import { ACCOUNT_TYPES, KINDS, kindNamed, spelled, statedType } from './kinds.ts'
import type { Kind, Value } from './kinds.ts'

interface Token {
  type: 'word' | 'text' | 'date' | 'integer' | 'mark' | 'end'
  text: string
  column: number
}

interface Condition {
  path: string
  type: Value
  op: string
  values: (string | boolean | number)[]
}

interface Order {
  path: string
  type: Value
  descending: boolean
}

interface Query {
  kind: string
  count: boolean
  // The properties asked for, and none for them all.
  only: string[]
  where: Condition[]
  order: Order[]
  start: number
  max: number
}

const MAX = 1000
const DEFAULT = 100
const TOKEN_RE = /\s+|'((?:\\.|[^'\\])*)'|(-?\d+)|([A-Za-z_][\w.]*)|(!=|<=|>=|[<>=(),*])/y

// The words the parser knows, which a refusal prints in quotes. Any other word
// is an identifier.
const KEYWORDS = new Set(
  'select from where in like order orderby by asc desc startposition maxresults iterator between contains true false null count current_date'.split(
    ' ',
  ),
)
const TAIL = ['","', '"iterator"', '"maxresults"', '"order"', '"orderby"', '"startposition"']
const AFTER_FIELDS = ['<EOF>', '","', '"from"', ...TAIL.slice(1), '"where"']
const AFTER_ENTITY = ['<EOF>', ...TAIL, '"where"']
const CONDITION = ['"("', '<NOT>', '<IDENTIFIER>', '<ID>', '<STRING>']
const LITERAL = ['"false"', '"true"']
const EQUALITIES = ['"="', '"!="', '"="', '"!="', '"="', '"!="']
const OPERATOR =
  `<EOF>|"."|<AND>|"between"|"contains"|"="|"in"|"iterator"|"like"|"maxresults"|"!="|<NOT>|<OR>|"order"|"orderby"|"startposition"|${EQUALITIES.join('|')}|"."`.split(
    '|',
  )
const RANGES = new Set(['<', '>', '<=', '>='])
const COMPARISONS = new Set(['=', '!=', ...RANGES])

function parseFault(detail: string): Fault {
  return new Fault('4000', 'Error parsing query', `QueryParserError: ${detail}`)
}

// The kinds whose refusals don't name the error they are.
const TERSE = new Set(['Account', 'Term', 'CompanyInfo', 'Preferences'])

function invalid(detail: string, kind = ''): Fault {
  const text = TERSE.has(kind) ? detail : `QueryValidationError: ${detail}`
  return new Fault('4001', 'Invalid query', text)
}

function image(token: Token): string {
  if (token.type === 'integer') return '<INTEGER>'
  if (token.type === 'text') return '<STRING>'
  if (token.type === 'date') return '<DATETIME>'
  if (token.type === 'mark' || KEYWORDS.has(token.text.toLowerCase()))
    return `"${token.text.toLowerCase()}"`
  return /^(and|or|not)$/i.test(token.text) ? `<${token.text.toUpperCase()}>` : '<IDENTIFIER>'
}

// The parser's refusal of a token: with the ones it would have taken, or bare
// for what it can read and does not serve.
function encountered(token: Token, expected?: readonly string[]): Fault {
  const at = `at line 1, column ${String(token.column)}`
  if (expected === undefined) return parseFault(`Encountered ${image(token)} "${token.text}" ${at}`)
  const said = token.type === 'text' ? `\\'${token.text}\\'` : token.text
  const found = token.type === 'end' ? '"<EOF>"' : `" ${image(token)} "${said} ""`
  const wanted = expected.map((one) => `    ${one} ${one === '<EOF>' ? '' : '...'}\n`).join('')
  return parseFault(
    `Encountered ${found} ${at}.\nWas expecting${expected.length === 1 ? '' : ' one of'}:\n${wanted}    `,
  )
}

function tokensOf(sql: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  while (at < sql.length) {
    TOKEN_RE.lastIndex = at
    const match = TOKEN_RE.exec(sql)
    if (match === null)
      throw parseFault(
        `Invalid content. Lexical error at line 1, column ${String(at + 1)}.  Encountered: ${JSON.stringify(sql.charAt(at))} after : ""`,
      )
    const [whole, quoted, integer, word, mark] = match
    const column = at + 1
    if (integer?.startsWith('-'))
      throw parseFault(
        `Invalid content. Lexical error at line 1, column ${String(column + whole.length)}.  Encountered: <EOF> after : "${whole}"`,
      )
    if (quoted !== undefined)
      tokens.push({ type: 'text', text: quoted.replace(/\\(.)/g, '$1'), column })
    else if (integer !== undefined) tokens.push({ type: 'integer', text: integer, column })
    else if (word !== undefined) tokens.push({ type: 'word', text: word, column })
    else if (mark !== undefined) tokens.push({ type: 'mark', text: mark, column })
    at += whole.length
  }
  tokens.push({ type: 'end', text: '', column: sql.length })
  return tokens
}

class Reader {
  private at = 0

  constructor(
    private readonly tokens: Token[],
    private readonly today: string,
  ) {}

  private peek(): Token {
    return this.tokens[this.at] ?? { type: 'end', text: '', column: 0 }
  }

  private next(): Token {
    const token = this.peek()
    this.at += 1
    return token
  }

  private is(word: string): boolean {
    const token = this.peek()
    return token.type !== 'text' && token.text.toLowerCase() === word
  }

  private take(word: string): boolean {
    if (!this.is(word)) return false
    this.at += 1
    return true
  }

  // A name, which no clause's own word can be.
  private word(expected: readonly string[]): string {
    const token = this.peek()
    if (token.type !== 'word' || image(token) !== '<IDENTIFIER>') throw encountered(token, expected)
    this.at += 1
    return token.text
  }

  read(): Query {
    if (!this.take('select')) throw encountered(this.peek(), ['"select"'])
    const only: string[] = []
    let count = false
    if (this.take('count')) {
      for (const mark of ['(', '*', ')'])
        if (!this.take(mark)) throw encountered(this.peek(), [`"${mark}"`])
      count = true
    } else if (!this.take('*') && !this.is('from'))
      do only.push(this.word(['"*"', '<IDENTIFIER>']))
      while (this.take(','))
    if (!this.take('from')) throw encountered(this.peek(), AFTER_FIELDS)
    const kind = this.entity()
    for (const path of only) propertyOf(kind, path)
    const query: Query = {
      kind,
      count,
      only,
      where: [],
      order: [],
      start: 1,
      max: DEFAULT,
    }
    // A word after the entity is a second name for it, whatever it was meant as.
    const alias = this.peek()
    if (alias.type === 'word' && image(alias) === '<IDENTIFIER>') this.at += 1
    if (this.take('where'))
      do query.where.push(this.condition(kind))
      while (this.take('and'))
    if (this.is('or')) throw encountered(this.peek())
    this.tail(query)
    return query
  }

  private entity(): string {
    const name = this.word(['<IDENTIFIER>'])
    const kind = kindNamed(name)
    if (kind !== undefined) return kind
    if (UNSERVED.has(name.toLowerCase())) throw unsupported(`a query on ${name}`)
    if (name.toLowerCase() === 'user') throw invalid(`Metadata not found for Entity: ${name}`)
    throw invalid(`invalid context declaration: ${name}`)
  }

  private condition(kind: string): Condition {
    if (this.is('(')) throw encountered(this.peek())
    // QuickBooks reads a NOT here and then ignores it.
    this.take('not')
    const said = this.word(CONDITION)
    const [path, type] = queryable(kind, said)
    const operator = this.peek()
    if (this.is('between') || this.is('contains') || this.is('or')) throw encountered(operator)
    if (this.take('in'))
      return checked(kind, { path, type, op: 'in', values: this.list(kind, said, type) })
    const op = operator.text.toLowerCase()
    if (op !== 'like' && !COMPARISONS.has(op)) throw encountered(operator, OPERATOR)
    this.at += 1
    const token = this.peek()
    if (op !== '=' && op !== '!=' && token.type !== 'text' && !this.is('current_date'))
      throw encountered(operator, OPERATOR)
    return checked(kind, { path, type, op, values: [this.literal(kind, said, type, op)] })
  }

  private list(kind: string, path: string, type: Value): (string | boolean | number)[] {
    if (!this.take('(')) throw encountered(this.peek(), ['"("'])
    const values = []
    do values.push(this.literal(kind, path, type))
    while (this.take(','))
    if (!this.take(')')) throw encountered(this.peek(), ['")"', '","'])
    return values
  }

  private literal(kind: string, path: string, type: Value, op = '='): string | boolean | number {
    const token = this.peek()
    if (op === 'like') {
      if (this.is('current_date')) throw encountered(token, ['<STRING>'])
      if (token.type === 'text' && /^\d{4}-\d\d-\d\d$/.test(token.text))
        throw encountered({ ...token, type: 'date', text: `\\'${token.text}\\'` }, ['<STRING>'])
    }
    if (this.take('null')) throw invalid('value is not set')
    if (this.take('current_date')) return this.today
    const flag = this.is('true')
    if (this.take('true') || this.take('false')) {
      if (type === 'flag') return flag
      throw new Fault(
        '4002',
        'Error processing query',
        "QueryProcessingError: class java.lang.Boolean cannot be cast to class java.lang.String (java.lang.Boolean and java.lang.String are in module java.base of loader 'bootstrap')",
      )
    }
    if (token.type !== 'text') throw encountered(token, LITERAL)
    this.at += 1
    const wrong =
      (op === 'like' && type !== 'text' && type !== 'choice') ||
      (type === 'number' && (token.text.trim() === '' || Number.isNaN(Number(token.text)))) ||
      (type === 'date' && !isDay(token.text.slice(0, 10))) ||
      (type === 'time' && Number.isNaN(instant(token.text, 'UTC')))
    if (wrong) throw invalid(`value ${token.text} is not valid for property '${path}'`, kind)
    if (type === 'flag') return token.text.toLowerCase() === 'true'
    if (type === 'number') return Number(token.text)
    return type === 'date' ? token.text.slice(0, 10) : token.text
  }

  private tail(query: Query): void {
    for (let token = this.peek(); token.type !== 'end'; token = this.peek()) {
      const by = this.take('order')
      if (by && !this.take('by')) throw encountered(this.peek(), ['"by"'])
      if (by || this.take('orderby')) {
        do {
          const [path, type] = queryable(query.kind, this.word(['<IDENTIFIER>']), 'sortable')
          if (type === 'flag' || UNSORTED[query.kind]?.includes(path) === true)
            throw invalid(`property '${path}' is not sortable`, query.kind)
          const descending = this.take('desc')
          if (!descending) this.take('asc')
          query.order.push({ path, type, descending })
        } while (this.take(','))
      } else if (this.take('startposition')) query.start = this.bounded(Infinity)
      else if (this.take('maxresults')) query.max = this.bounded(MAX)
      else
        throw encountered(
          token,
          query.where.length > 0 ? ['<EOF>', '<AND>', ...TAIL] : AFTER_ENTITY,
        )
    }
  }

  private bounded(max: number): number {
    const token = this.next()
    if (token.type !== 'integer') throw encountered(token, ['<INTEGER>'])
    if (Number(token.text) < 1)
      throw invalid(`value ${token.text} is too small. Min allowed value is 1`)
    if (Number(token.text) > max)
      throw invalid(`value ${token.text} is too large. Max allowed value is ${String(max)}`)
    return Number(token.text)
  }
}

// Entities QuickBooks can query and the sim doesn't hold.
const UNSERVED = new Set(
  `attachable budget class companycurrency creditcardpayment creditmemo customertype department
   deposit employee estimate exchangerate inventoryadjustment journalcode paymentmethod
   purchaseorder recurringtransaction refundreceipt reimbursecharge salesreceipt taxagency taxcode
   taxrate timeactivity transfer vendorcredit`.split(/\s+/),
)

function kindOf(kind: string): Kind {
  const found = KINDS[kind]
  if (found === undefined) throw invalid(`invalid context declaration: ${kind}`)
  return found
}

// Properties the service filters on and won't sort by, besides every flag.
const UNSORTED: Readonly<Record<string, readonly string[]>> = {
  Customer: ['PrimaryEmailAddr'],
  Vendor: ['PrimaryEmailAddr'],
  Account: [
    ...['AccountType', 'AccountSubType', 'Classification', 'CurrentBalance', 'Description'],
    'ParentRef',
  ],
  Invoice: ['CustomerRef', 'SalesTermRef'],
  Payment: ['CustomerRef'],
}

// Fields an entity has that can't be asked for by name.
const WITHHELD: Readonly<Record<string, readonly string[]>> = {
  Customer: ['BillAddr', 'CurrencyRef', 'ShipAddr', 'domain', 'sparse'],
  Vendor: ['domain', 'sparse'],
  Item: ['AssetAccountRef', 'domain', 'sparse'],
  Account: ['domain', 'sparse'],
  Term: ['domain', 'sparse'],
  Invoice: [
    ...['AllowOnlineACHPayment', 'AllowOnlineAffirmPayment', 'AllowOnlineCreditCardPayment'],
    ...['AllowOnlinePayPalPayment', 'AllowOnlinePayment', 'DeliveryInfo', 'FreeFormAddress'],
  ],
  Bill: ['LinkedTxn', 'domain', 'sparse'],
  BillPayment: ['CheckPayment', 'CreditCardPayment', 'PayType'],
  Purchase: ['PurchaseEx', 'domain', 'sparse'],
  JournalEntry: ['Adjustment', 'CurrencyRef', 'TotalAmt', 'TxnTaxDetail', 'domain', 'sparse'],
}

// Fields that can be asked for and are then left out.
const UNSAID: Readonly<Record<string, readonly string[]>> = {
  Customer: ['Job', 'WebAddr'],
  Invoice: ['ShipAddr', 'TxnTaxDetail'],
}

// A property to answer, which most fields of the entity are.
function propertyOf(kind: string, path: string): void {
  const { fields, ignored } = kindOf(kind)
  const [name = '', part] = path.split('.')
  const known = fields.size === 0 || spelled([...fields, ...ignored], name) !== undefined
  const whole = part === undefined || !/(Ref|EmailAddr)$/i.test(name)
  if (!known || !whole || spelled(WITHHELD[kind] ?? [], name) !== undefined)
    throw invalid(`Property ${path} not found for Entity ${kind}`, kind)
}

// Whether the service has a comparison to make, refusing those it fails on.
function checked(kind: string, condition: Condition): Condition {
  const { path, type, op, values } = condition
  const [value = ''] = values.map(String)
  const equal = op === '=' || op === 'in'
  if (type === 'choice' && !equal)
    throw new Fault('2090', 'Invalid Number', `Invalid Number : ${value}`)
  if (kind === 'Item' && path === 'Type') {
    const wrong = values.map(String).find((one) => spelled(ITEM_TYPES, one) === undefined)
    if (wrong !== undefined)
      throw badProperty(`Property Name:${wrong} specified is unsupported or invalid`)
  }
  if (path === 'PaymentType') {
    const wrong = values.map(String).find((one) => !PAYMENT_TYPES.includes(one))
    if (wrong !== undefined)
      throw new Fault(
        '4002',
        'Error processing query',
        `QueryProcessingError: Purchase type ${wrong} is invalid.`,
      )
  }
  if (path === 'AccountType' && equal && values.some((one) => !(String(one) in ACCOUNT_TYPES))) {
    const element = `AccountType.${op === 'in' ? 'matchesAny' : 'equals'}`
    throw badProperty(`invalid value for field : ${element}`, element)
  }
  const failing =
    (kind === 'Term' && path === 'Id' && (op === '!=' || op === 'like')) ||
    (path === 'CurrentBalance' && (op === '=' || op === '!=')) ||
    (path === 'SubAccount' && op === '!=')
  if (failing) throw badProperty()
  return condition
}

const ITEM_TYPES = ['Category', 'Group', 'Inventory', 'NonInventory', 'Service']
const PAYMENT_TYPES = ['Cash', 'Check', 'CreditCard']

// Comparisons the service takes and then ignores, so that they are true of
// every row: whether one is, and whether the rows are asked for by Id.
type Ignores = (condition: Condition, byId: boolean) => boolean
const ofNames: Ignores = ({ type, op }, byId) =>
  RANGES.has(op) && (type === 'text' || type === 'flag') && !byId
const IGNORES: Readonly<Record<string, Ignores>> = {
  Customer: (condition, byId) =>
    condition.path === 'BalanceWithJobs' ||
    (condition.path === 'Balance' && condition.op === 'in') ||
    ofNames(condition, byId),
  Vendor: ofNames,
  Account: ({ path, type, op }) => {
    if (type === 'time') return op === '='
    if (op === 'like') return !/Name$|^Description$|^AcctNum$/.test(path)
    return RANGES.has(op) || op === '!=' || (path === 'CurrentBalance' && op === 'in')
  },
  Term: ({ path, type, op }) => RANGES.has(op) && path !== 'Id' && type !== 'time',
}

function queryable(
  kind: string,
  path: string,
  use: 'queryable' | 'sortable' = 'queryable',
): [path: string, type: Value] {
  const { fields, ignored, query } = kindOf(kind)
  const name = spelled(Object.keys(query), path) ?? path
  const type = query[name]
  if (type !== undefined) return [name, type]
  if (fields.size === 0 || spelled([...fields, ...ignored], path) !== undefined)
    throw invalid(`property '${path}' is not ${use}`, kind)
  throw invalid(`Property ${path} not found for Entity ${kind}`, kind)
}

type Side = string | number | boolean | null

// Text compares whatever its case, ids by their number with words after them,
// and nothing at all comes last.
function order(a: Side, b: Side, path: string): number {
  if (a === b) return 0
  if (a === null || b === null) return a === null ? 1 : -1
  if (/(^Id|Ref)$/.test(path)) {
    const [one, other] = [a, b].map((id) => /^\d+$/.test(String(id)))
    if (one !== other) return one ? -1 : 1
    if (one) return Number(a) - Number(b)
  }
  if (typeof a === 'string' && typeof b === 'string')
    return Buffer.compare(Buffer.from(a.toLowerCase()), Buffer.from(b.toLowerCase()))
  return a < b ? -1 : 1
}

// Each letter folded by itself, as a whole text can change its length.
function letters(text: string): string[] {
  return Array.from(text, (one) => one.toUpperCase())
}

// A pattern is the whole of a text, but on an account it is a part of one. Only
// the last % is ever gone back to, so many of them cost no more than a few.
function likeness(pattern: string, kind: string): (text: string) => boolean {
  const want = letters(kind === 'Account' ? `%${pattern}%` : pattern)
  return (text) => {
    const held = letters(text)
    let [at, from, any] = [0, 0, -1]
    for (let i = 0; i < held.length;) {
      if (want[at] === '%') {
        any = at++
        from = i
      } else if (want[at] === '_' || want[at] === held[i]) {
        at++
        i++
      } else if (any >= 0) {
        at = any + 1
        i = ++from
      } else return false
    }
    return want.slice(at).every((one) => one === '%')
  }
}

// The property a condition or an order is about: a customer's balance takes in
// those under it.
function heldBy(books: Books, row: Row, path: string): Side {
  // A purchase that states it is a plain expense is found by no payment type.
  if (path === 'PaymentType' && statedType(row.data) === 'Expense') return null
  const asked = row.kind === 'Customer' && path === 'Balance' ? 'BalanceWithJobs' : path
  return side(books.property(row, asked))
}

function matcher(condition: Condition, books: Books, kind: string): (row: Row) => boolean {
  const { path, type, op } = condition
  // A classification is the one text that is matched in its own case.
  const folded = (one: Side): Side =>
    typeof one === 'string' && path !== 'Classification' ? one.toLowerCase() : one
  const values: Side[] = condition.values.map((value) => {
    if (type === 'time') return instant(String(value), books.zone)
    return folded(value)
  })
  const like = op === 'like' ? likeness(String(condition.values[0]), kind) : null
  const [wanted = null] = values
  return (row) => {
    let held = heldBy(books, row, path)
    // A transaction or an item with no text has it empty, though it doesn't equal
    // ''; what a customer, a vendor or an account lacks, or a reference, is no
    // match for anything.
    const named = ['Customer', 'Vendor', 'Account'].includes(kind) || path.endsWith('Ref')
    if (held === null && type === 'text' && !named && op !== '=' && op !== 'in') held = ''
    if (held === null) return false
    if (like) return like(String(held))
    const value = folded(held)
    if (op === 'in') return values.includes(value)
    if (op === '=') return value === wanted
    if (op === '!=') return value !== wanted
    const by = order(value, wanted, path)
    if (op === '<') return by < 0
    if (op === '>') return by > 0
    return op === '<=' ? by <= 0 : by >= 0
  }
}

function side(value: JsonValue): Side {
  return typeof value === 'object' ? null : value
}

// What a row has whatever was asked for.
const GIVEN: Readonly<Record<string, (entity: Fields) => Fields>> = {
  Invoice: ({ BillAddr }) => {
    const { Id } = obj(BillAddr)
    return { LinkedTxn: [], Line: [], ...(Id === undefined ? {} : { BillAddr: { Id } }) }
  },
  Bill: ({ SyncToken = null }) => ({ SyncToken, Line: [] }),
  Payment: ({ SyncToken = null }) => ({ SyncToken, Line: [] }),
  BillPayment: ({ SyncToken = null, Line = [] }) => ({ SyncToken, Line }),
  Purchase: ({ SyncToken = null, PaymentType = null, PurchaseEx }) => ({
    SyncToken,
    PaymentType,
    ...(PurchaseEx === undefined ? {} : { PurchaseEx }),
  }),
  JournalEntry: ({ Line = [] }) => ({ Adjustment: false, Line }),
}

// One field as it is when asked for by name, which is not always as it is in
// the whole entity.
function chosen(entity: Fields, kind: string, name: string): JsonValue | undefined {
  const value = entity[name]
  const unsaid = name === 'sparse' || UNSAID[kind]?.includes(name) === true
  if (value === undefined || unsaid) return undefined
  if (name.startsWith('CurrentBalance') && typeof value === 'number') {
    const debit = ACCOUNT_TYPES[str(entity.AccountType)]?.debit === true
    return debit || value === 0 ? value : -value
  }
  if (name === 'Line' && (kind === 'Bill' || kind === 'Purchase'))
    return arr(value).map((line) => {
      const { Id = null, DetailType = null } = obj(line)
      return { Id, ...(kind === 'Bill' ? { LinkedTxn: [] } : {}), DetailType }
    })
  return value
}

function pick(kind: string, entity: Fields, only: readonly string[]): Fields {
  if (only.length === 0) return entity
  const row: Fields = { sparse: true, Id: entity.Id ?? null, ...GIVEN[kind]?.(entity) }
  for (const path of only) {
    const [said = '', part] = path.split('.')
    const name = spelled(Object.keys(entity), said)
    if (name === undefined) continue
    const value = chosen(entity, kind, name)
    if (part === undefined) {
      if (value !== undefined) row[name] = value
      continue
    }
    // Part of a field is given for its times, and else left out.
    const inside = spelled(Object.keys(obj(value)), part)
    if (name === 'MetaData' && inside !== undefined)
      row[name] = { ...obj(row[name]), [inside]: obj(value)[inside] ?? null }
  }
  return row
}

// The kinds a list of which says how many it has.
const COUNTED = new Set(['Invoice', 'Bill', 'BillPayment', 'JournalEntry'])

// What the query endpoint answers for one statement.
export function queryResponse(books: Books, sql: string, today: string): Fields {
  if (sql.trim() === '')
    throw new Fault('4000', 'Error parsing query', 'QueryParserError: null', 'Query')
  const query = new Reader(tokensOf(sql), today).read()
  const { kind } = query
  const { name, query: properties } = kindOf(kind)
  const byId = query.order[0]?.path === 'Id'
  const tests = query.where
    .filter((condition) => IGNORES[kind]?.(condition, byId) !== true)
    .map((condition) => matcher(condition, books, kind))
  // A list of names leaves the inactive out unless the query speaks of Active.
  if (properties.Active !== undefined && !query.where.some(({ path }) => path === 'Active'))
    tests.push((row) => row.data.Active !== false)
  const rows = books.all(kind).filter((row) => tests.every((test) => test(row)))
  if (query.count) return { totalCount: rows.length }
  const sorts: Order[] =
    query.order.length > 0
      ? query.order
      : name === undefined
        ? [{ path: 'MetaData.LastUpdatedTime', type: 'time', descending: true }]
        : [{ path: name, type: 'text', descending: false }]
  const keyed = rows.map((row) => ({
    row,
    keys: sorts.map(({ path }) => heldBy(books, row, path)),
  }))
  keyed.sort((a, b) => {
    for (const [i, { path, descending }] of sorts.entries()) {
      const by = order(a.keys[i] ?? null, b.keys[i] ?? null, path)
      if (by !== 0) return descending ? -by : by
    }
    return name === undefined ? b.row.seq - a.row.seq : a.row.seq - b.row.seq
  })
  const page = keyed.slice(query.start - 1, query.start - 1 + query.max)
  if (page.length === 0) return {}
  return {
    [kind]: page.map(({ row }) => pick(kind, books.entity(row), query.only)),
    startPosition: query.start,
    maxResults: page.length,
    ...(COUNTED.has(kind) ? { totalCount: page.length } : {}),
  }
}
